"""DivergenceQuant 全链路主进程 (engine).

组装 M02~M09 的常驻运行入口：
行情采集 → 币池初筛 → 趋势分类 → 背离检测 → 选币 → 策略信号 → 风控裁决 → (OMS 订单准备)

用法:
    python -m dquant.scheduler.engine --source synthetic --once   # 离线冒烟
    python -m dquant.scheduler.engine --source okx                # OKX 公开行情(无需 Key)
    python -m dquant.scheduler.engine --source okx --interval 30

说明:
- 默认 dry-run: 只生成风控决策与订单请求日志, 绝不下单。
- --source synthetic 使用确定性随机游走 K 线, 用于无网络环境验证全链路接线。
"""

from __future__ import annotations

import argparse
import asyncio
import json
import logging
import math
import os
import random
import sys
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from decimal import Decimal
from pathlib import Path
from zoneinfo import ZoneInfo

from sqlalchemy import create_engine
from sqlalchemy.orm import Session, sessionmaker

import dquant.strategies  # noqa: F401  导入即注册全部内置策略
from dquant.adapters.base import ExchangeAdapter
from dquant.contracts import (
    Candle,
    Instrument,
    OrderState,
    OrderType,
    Position,
    PositionSide,
    Ticker,
)
from dquant.contracts.types import (
    CandleBar,
    DivergenceKind,
    InstrumentState,
    InstrumentType,
    SignalAction,
)
from dquant.core.divergence import detect_divergences
from dquant.core.indicators import atr as atr_series
from dquant.core.indicators import sma as sma_series
from dquant.core.regime import InsufficientCandlesError, classify_regime
from dquant.core.screener import ScreenerConfig, ScreenerInputs, derive_divergence_id
from dquant.core.universe import UniverseConfig, screen_universe
from dquant.data.candles import utc_now_ms
from dquant.data.collector import AsyncAdapterRunner, update_incremental
from dquant.data.store import load_candles_between, upsert_candles
from dquant.db.models import Base, RiskDecisionModel, StrategySignalModel
from dquant.execution.okx_gateway import OkxGateway
from dquant.execution.oms import OMS, ExecutionConfig
from dquant.execution.ports import BalanceSnapshot, OrderRequest, ProtectionRequest
from dquant.execution.reconcile import Reconciler
from dquant.execution.state import build_client_order_id
from dquant.risk.killswitch import KillSwitch
from dquant.risk.manager import MarketRiskContext, RiskConfig, RiskManager, RiskRequest
from dquant.runtime import StrategyRuntimeConfig
from dquant.scheduler.persistence import ScreenerRunStore
from dquant.scheduler.runner import ScreenerScheduler, bar_period_ms, last_closed_bar_ts
from dquant.scheduler.service import ScreenerService
from dquant.security import CredentialStore, CredentialStoreError
from dquant.settings import AppSettings, load_settings
from dquant.simulation import PaperBroker
from dquant.strategies import create_strategy, list_strategies
from dquant.strategies.atr_stop import trailing_stop
from dquant.strategies.base import BaseStrategy, StrategyContext

logger = logging.getLogger("dquant.engine")

OKX_PUBLIC_BASE_URL = "https://www.okx.com"
DEFAULT_DB_PATH = os.getenv("DQUANT_ENGINE_DB", "data/engine.db")

# OKX 模拟盘凭证的环境变量名 (.env.example 同名)
OKX_DEMO_KEY_ENV = "OKX_DEMO_API_KEY"
OKX_DEMO_SECRET_ENV = "OKX_DEMO_API_SECRET"
OKX_DEMO_PASSPHRASE_ENV = "OKX_DEMO_PASSPHRASE"


def load_env_file(path: str | Path = ".env") -> dict[str, str]:
    """读取 .env 键值对并注入环境变量 (已存在的环境变量不覆盖)。

    行格式 KEY=VALUE, 支持 # 注释与成对引号; 无第三方依赖。
    """
    env_path = Path(path)
    if not env_path.is_file():
        return {}
    loaded: dict[str, str] = {}
    for raw in env_path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, value = line.partition("=")
        key = key.strip()
        value = value.strip().strip("'\"")
        if key and key not in os.environ:
            os.environ[key] = value
            loaded[key] = value
    return loaded


def load_okx_credentials() -> OkxCredentials | None:  # noqa: F821
    """优先从环境变量读取，否则读取 API 写入的加密凭证文件。"""
    from dquant.adapters.okx import OkxCredentials

    api_key = os.environ.get(OKX_DEMO_KEY_ENV, "").strip()
    secret = os.environ.get(OKX_DEMO_SECRET_ENV, "").strip()
    passphrase = os.environ.get(OKX_DEMO_PASSPHRASE_ENV, "").strip()
    if not (api_key and secret and passphrase):
        try:
            return CredentialStore().load()
        except CredentialStoreError:
            return None
    return OkxCredentials(api_key=api_key, secret=secret, passphrase=passphrase)

SYNTH_UNIVERSE = (
    "BTC-USDT-SWAP",
    "ETH-USDT-SWAP",
    "SOL-USDT-SWAP",
    "BNB-USDT-SWAP",
    "XRP-USDT-SWAP",
    "DOGE-USDT-SWAP",
    "ADA-USDT-SWAP",
    "AVAX-USDT-SWAP",
)

# 各周期需要的历史根数 (SMA200 预热 + 分类器 220 根下限 + 缓冲)
_BARS_NEEDED = {
    CandleBar.ONE_DAY: 260,
    CandleBar.FOUR_HOUR: 320,
    CandleBar.ONE_HOUR: 420,
    CandleBar.FIFTEEN_MINUTE: 2000,
    CandleBar.FIVE_MINUTE: 3000,
}


# ---------------------------------------------------------------------------
# 同步 Session 包装成 ScreenerRunStore 需要的异步协议 (单引擎, 避免 SQLite 双引擎锁)
# ---------------------------------------------------------------------------
class _AsyncSessionShim:
    def __init__(self, sync_session: Session) -> None:
        self._s = sync_session

    async def execute(self, statement):  # noqa: ANN001
        return self._s.execute(statement)

    async def merge(self, instance):  # noqa: ANN001
        return self._s.merge(instance)

    def add_all(self, instances) -> None:  # noqa: ANN001
        self._s.add_all(instances)

    async def flush(self) -> None:
        self._s.flush()

    async def commit(self) -> None:
        self._s.commit()

    async def rollback(self) -> None:
        self._s.rollback()


class _SessionFactoryShim:
    """可复用的 session 上下文工厂 (同一时刻只有一个在途事务)。"""

    def __init__(self, sync_factory: sessionmaker) -> None:
        self._factory = sync_factory

    def __call__(self) -> _SessionFactoryShim:
        return self

    async def __aenter__(self) -> _AsyncSessionShim:
        self._session = self._factory()
        return _AsyncSessionShim(self._session)

    async def __aexit__(self, exc_type, exc, tb) -> None:
        self._session.close()


class NullGateway:
    """dry-run 网关: 允许构造 OMS 与 build_order_request, 但任何真实调用都会报错。"""

    async def place_order(self, request: OrderRequest):  # noqa: ANN201
        raise RuntimeError("dry-run 模式禁止真实下单")

    async def cancel_order(self, inst_id: str, cl_ord_id: str) -> None:
        raise RuntimeError("dry-run 模式禁止撤单")

    async def place_protection_order(self, request: ProtectionRequest) -> str:
        raise RuntimeError("dry-run 模式禁止保护单")

    async def fetch_open_orders(self) -> list:
        return []

    async def fetch_order(self, cl_ord_id: str):  # noqa: ANN202
        return None

    async def fetch_positions(self) -> list:
        return []

    async def fetch_balance(self) -> BalanceSnapshot:
        return BalanceSnapshot(equity=Decimal("0"), available=Decimal("0"), upl=Decimal("0"))

    async def set_leverage(self, inst_id: str, lever: int, mgn_mode: str) -> None:
        return None

    async def set_position_mode(self, mode: str) -> None:
        return None


# ---------------------------------------------------------------------------
# 确定性合成行情 (无网络冒烟用)
# ---------------------------------------------------------------------------
def _synth_candles(
    inst_id: str, bar: CandleBar, count: int, end_ts: int, seed: int
) -> list[Candle]:
    rng = random.Random(f"{inst_id}:{bar.value}:{seed}")
    period = bar_period_ms(bar)
    start_ts = end_ts - period * (count - 1)
    price = 100.0
    out: list[Candle] = []
    drift = rng.uniform(-0.002, 0.002)
    for i in range(count):
        ts = start_ts + period * i
        shock = rng.gauss(drift, 0.012)
        price = max(1.0, price * math.exp(shock))
        hi = price * (1 + abs(rng.gauss(0, 0.004)))
        lo = price * (1 - abs(rng.gauss(0, 0.004)))
        vol = rng.uniform(100, 5000)
        out.append(
            Candle(
                inst_id=inst_id,
                bar=bar,
                ts_ms=ts,
                open=Decimal(str(round(lo, 8))),
                high=Decimal(str(round(hi, 8))),
                low=Decimal(str(round(lo, 8))),
                close=Decimal(str(round(price, 8))),
                volume=Decimal(str(round(vol, 4))),
                quote_volume=Decimal(str(round(vol * price, 4))),
                confirmed=True,
            )
        )
    return out


def _synth_instruments() -> list[Instrument]:
    return [
        Instrument(
            inst_id=inst_id,
            inst_type=InstrumentType.SWAP,
            base=inst_id.split("-")[0],
            quote="USDT",
            state=InstrumentState.LIVE,
            ct_val=Decimal("0.01"),
            lot_sz=Decimal("1"),
            min_sz=Decimal("1"),
            tick_sz=Decimal("0.0001"),
        )
        for inst_id in SYNTH_UNIVERSE
    ]


def _synth_tickers() -> list[Ticker]:
    rng = random.Random(42)
    out: list[Ticker] = []
    for inst_id in SYNTH_UNIVERSE:
        last = Decimal(str(round(rng.uniform(0.1, 60000), 4)))
        out.append(
            Ticker(
                inst_id=inst_id,
                last=last,
                bid=None,
                ask=None,
                quote_volume_24h=Decimal(str(rng.uniform(25_000_000, 800_000_000))),
                ts_ms=utc_now_ms(),
            )
        )
    return out


# ---------------------------------------------------------------------------
# 策略分发与开仓仲裁
# ---------------------------------------------------------------------------
def select_signals(
    strategies: Sequence[BaseStrategy],
    contexts: Sequence[StrategyContext],
    log: logging.Logger | None = None,
) -> list:
    """按 active 顺序分发策略并执行开仓仲裁。

    规则:
    1. 同一 signal_id 只保留首个 (幂等去重);
    2. 同一币种每根 K 线只允许一个策略的开仓信号胜出——先到先得,
       顺序即 strategies 列表顺序 (配置 strategies.active 的书写顺序);
    3. 平仓/减仓/移动止损等管理类信号不受仲裁限制 (风控与 OMS 自行幂等)。
    """
    log = log or logger
    claimed: dict[str, str] = {}
    seen_ids: set[str] = set()
    signals: list = []
    for strategy in strategies:
        for ctx in contexts:
            if not strategy.accepts(ctx.candidate):
                continue
            position = getattr(ctx, "position", None)
            if position is not None and position.strategy != strategy.name:
                # 持仓只能由开仓策略管理，避免 S1/S2/S3/MHD 重复平仓。
                continue
            for sig in strategy.on_bar(ctx):
                if sig.signal_id in seen_ids:
                    continue
                seen_ids.add(sig.signal_id)
                if sig.action is SignalAction.OPEN:
                    owner = claimed.get(sig.inst_id)
                    if owner is not None and owner != sig.strategy_name:
                        log.info(
                            "开仓仲裁: %s 在 %s 上的开仓让位给 %s",
                            sig.strategy_name, sig.inst_id, owner,
                        )
                        continue
                    claimed.setdefault(sig.inst_id, sig.strategy_name)
                signals.append(sig)
    return signals


# ---------------------------------------------------------------------------
# 主引擎
# ---------------------------------------------------------------------------
@dataclass
class EngineOptions:
    source: str = "synthetic"          # synthetic | okx
    dry_run: bool = True
    db_path: str = DEFAULT_DB_PATH
    once: bool = False
    interval_sec: float = 30.0
    config_path: str | None = None
    top_n: int = 8
    seed: int = 7
    strategies: Sequence[str] | None = None  # 覆盖 config 的 strategies.active


class TradingEngine:
    def __init__(self, options: EngineOptions) -> None:
        self.options = options
        load_env_file()  # .env 中的密钥/连接串注入环境 (不覆盖已有变量)
        self.settings: AppSettings = self._load_settings()
        db_file = Path(options.db_path)
        if not db_file.is_absolute():
            db_file = Path.cwd() / db_file
        db_file.parent.mkdir(parents=True, exist_ok=True)
        legacy_db = Path.cwd() / "engine.db"
        if (
            not db_file.is_file()
            and legacy_db.is_file()
            and legacy_db.resolve() != db_file.resolve()
        ):
            import shutil
            try:
                shutil.copy2(legacy_db, db_file)
            except OSError:
                pass
        self._sync_engine = create_engine(f"sqlite:///{db_file.as_posix()}", future=True)
        Base.metadata.create_all(self._sync_engine)
        self._session_factory = sessionmaker(self._sync_engine, future=True)
        self._screener_store = ScreenerRunStore(_SessionFactoryShim(self._session_factory))  # type: ignore[arg-type]

        self.instruments: dict[str, Instrument] = {i.inst_id: i for i in _synth_instruments()}
        self.kill_switch = KillSwitch()
        self.risk_manager = RiskManager(
            config=RiskConfig.from_settings(self.settings.risk),
            instruments=self.instruments,
            kill_switch=self.kill_switch,
        )
        self.paper_broker = PaperBroker(self._session_factory, self.instruments)
        self.runtime_config = StrategyRuntimeConfig()
        self._runtime_revision = self.runtime_config.revision()
        self._applied_sizing: tuple[Decimal, Decimal, Decimal] | None = None
        self._equity = Decimal("10000")
        self._paper_realized_pnl = Decimal("0")
        self._funding_rates: dict[str, Decimal] = {}
        self._last_equity_sync_ms = 0
        self._live_state_path = Path.cwd() / "data" / "live_state.json"
        self._live_state: dict[str, dict] = self._load_live_state()
        self._live_positions: list[Position] = []
        self._last_protection_sync_ms = 0
        self.strategies: list[BaseStrategy] = self._build_strategies()
        self.oms: OMS = OMS(NullGateway(), config=ExecutionConfig(mode="demo"))  # type: ignore[arg-type]
        self._adapter: ExchangeAdapter | None = None
        self._gateway: OkxGateway | None = None
        self._last_inputs: ScreenerInputs | None = None
        self._seq = 0

    # -- 初始化 ------------------------------------------------------------
    def _load_settings(self) -> AppSettings:
        path = self.options.config_path or os.environ.get(
            "DQUANT_CONFIG_PATH", "config/config.yaml"
        )
        if Path(path).exists():
            return load_settings(path)
        return load_settings()

    def _load_live_state(self) -> dict[str, dict]:
        """加载真实模拟盘持仓归属、保护单映射与风控盈亏基线（重启后恢复状态）。"""

        default: dict[str, dict] = {
            "owners": {},
            "protections": {},
            "risk_tracking": {},
        }
        try:
            data = json.loads(self._live_state_path.read_text(encoding="utf-8"))
        except (FileNotFoundError, json.JSONDecodeError):
            return default
        if not isinstance(data, dict):
            return default
        owners = data.get("owners")
        protections = data.get("protections")
        risk_tracking = data.get("risk_tracking")
        return {
            "owners": dict(owners) if isinstance(owners, dict) else {},
            "protections": dict(protections) if isinstance(protections, dict) else {},
            "risk_tracking": dict(risk_tracking) if isinstance(risk_tracking, dict) else {},
        }

    def _save_live_state(self) -> None:
        self._live_state_path.parent.mkdir(parents=True, exist_ok=True)
        temp = self._live_state_path.with_suffix(".json.tmp")
        temp.write_text(
            json.dumps(self._live_state, ensure_ascii=False, indent=2, sort_keys=True) + "\n",
            encoding="utf-8",
        )
        os.chmod(temp, 0o600)
        os.replace(temp, self._live_state_path)

    @staticmethod
    def _position_key(inst_id: str, pos_side: PositionSide) -> str:
        return f"{inst_id}:{pos_side.value}"

    def _build_strategies(self) -> list[BaseStrategy]:
        """按运行时配置 > CLI 覆盖 > config.yaml 从注册器装配策略模块。

        - active 列表顺序即同币种开仓冲突时的优先级
        - 未注册的策略名告警并跳过, 不阻断引擎启动
        - params 先读 config.yaml, 再由 data/strategy_runtime.json 热覆盖
        """
        configured = list(self.settings.strategies.active)
        runtime_active = self.runtime_config.snapshot()["active"]
        active = list(
            self.options.strategies
            or runtime_active
            or configured
        )
        params_map = self.settings.strategies.params
        known = set(list_strategies())
        built: list[BaseStrategy] = []
        for name in active:
            if name not in known:
                logger.warning("策略 %s 未注册(可用: %s), 已跳过", name, sorted(known))
                continue
            params = dict(params_map.get(name) or {})
            params.update(self.runtime_config.params_for(name))
            built.append(create_strategy(name, params))
        if not built:
            logger.warning("active 策略列表为空, 引擎将只选币不产生交易信号")
        logger.info(
            "策略装配: active=%s loaded=%s",
            active,
            [s.name for s in built],
        )
        return built

    def _reload_strategies_if_needed(self) -> None:
        """检测运行时参数文件变化并热重建策略实例；坏配置不阻断旧实例。"""

        revision = self.runtime_config.revision()
        if revision == self._runtime_revision:
            return
        try:
            rebuilt = self._build_strategies()
        except Exception as exc:  # noqa: BLE001 - 配置错误不得让引擎退出
            logger.error("策略参数热更新失败，保留旧参数: %s", exc)
            return
        self.strategies = rebuilt
        self._runtime_revision = revision
        logger.info(
            "策略参数已热更新: %s",
            {s.name: dict(s.params) for s in rebuilt},
        )

    async def _init_okx(self) -> None:
        from dquant.adapters.okx import OkxAdapter, UrllibTransport

        creds = load_okx_credentials()
        if creds is None and os.getenv("DQUANT_REQUIRE_PRIVATE_API", "NO").upper() == "YES":
            raise RuntimeError(
                "DQUANT_REQUIRE_PRIVATE_API=YES，但 OKX_DEMO_API_KEY/SECRET/PASSPHRASE 未完整配置"
            )
        if creds is not None:
            logger.info("OKX 模拟盘密钥已加载 (私有接口可用: 余额/持仓/订单)")
        else:
            logger.info(
                "未检测到 OKX 密钥 (%s/%s/%s), 仅使用公开行情接口 (K线/Ticker 无需密钥)",
                OKX_DEMO_KEY_ENV, OKX_DEMO_SECRET_ENV, OKX_DEMO_PASSPHRASE_ENV,
            )
        transport = UrllibTransport(OKX_PUBLIC_BASE_URL, creds, simulated_trading=True)
        adapter = OkxAdapter(transport, mode="demo")
        transport.clock_offset_ms = await adapter.sync_time()
        self._adapter = adapter
        if creds is not None:
            self._gateway = OkxGateway(adapter)
            self.oms = OMS(
                self._gateway,
                config=ExecutionConfig(mode="demo", require_recovery=True),
            )
            try:
                report = await self.oms.recover(Reconciler(self._gateway, self.oms.store))
                logger.info(
                    "OKX 启动对账完成: open_orders=%d positions=%d unresolved=%d safe=%s",
                    len(report.adopted_remote_orders),
                    report.position_count,
                    len(report.unresolved_orders),
                    report.safe_to_resume,
                )
            except Exception as exc:  # noqa: BLE001
                logger.error("OKX 启动对账失败，已保持开仓锁定: %s", exc)
            try:
                balance = await adapter.fetch_balance()
                usdt = balance.details.get("USDT")
                self._equity = usdt.equity if usdt is not None else balance.total_equity_usd
                logger.info("密钥验证通过, 模拟盘 USDT 权益: %s USDT", self._equity)
            except Exception as exc:  # noqa: BLE001
                logger.warning("密钥验证失败 (行情采集不受影响): %s", exc)

    async def initialize(self) -> None:
        if self.options.source == "okx":
            await self._init_okx()
            instruments = await self._adapter.load_instruments(InstrumentType.SWAP)  # type: ignore[union-attr]
            self.instruments = {i.inst_id: i for i in instruments if i.quote == "USDT"}
            self.risk_manager = RiskManager(
                config=RiskConfig.from_settings(self.settings.risk),
                instruments=self.instruments,
                kill_switch=self.kill_switch,
            )
        self.paper_broker = PaperBroker(self._session_factory, self.instruments)
        if not self.options.dry_run and self._gateway is not None:
            await self._refresh_live_positions()
            await self._sync_live_protections()
        logger.info(
            "engine 初始化完成 source=%s universe=%d dry_run=%s equity=%s",
            self.options.source,
            len(self.instruments),
            self.options.dry_run,
            self._equity,
        )

    # -- 行情采集 ------------------------------------------------------------
    async def collect_once(self) -> int:
        now = utc_now_ms()
        if self.options.source == "synthetic":
            end_1h = last_closed_bar_ts(now, CandleBar.ONE_HOUR)
            candles: list[Candle] = []
            for inst_id in self.instruments:
                for bar, count in _BARS_NEEDED.items():
                    end_ts = min(last_closed_bar_ts(now, bar), end_1h)
                    if bar is CandleBar.ONE_DAY:
                        # 日线必须对齐北京时间 00:00 (UTC 16:00), 见 data/candles.py 质检规则
                        end_ts -= (end_ts - 57_600_000) % 86_400_000
                    candles.extend(_synth_candles(inst_id, bar, count, end_ts, self.options.seed))
            with self._session_factory() as session:
                written = 0
                for i in range(0, len(candles), 100):  # SQLite 单语句变量上限, 分批 upsert
                    written += upsert_candles(session, candles[i : i + 100])
                session.commit()
            logger.info("synthetic 采集完成: %d 根 K 线", written)
            return written

        adapter = self._adapter
        assert adapter is not None
        tickers = await adapter.fetch_tickers(InstrumentType.SWAP)
        # 采集前预筛: 历史根数尚未入库(首轮全为 0), 以 1 占位放行, 仅按成交额/状态/计价币排序;
        # 真正带历史根数门槛的筛选发生在数据落库后的 _build_inputs_sync。
        history = {inst_id: 1 for inst_id in self.instruments}
        selected = screen_universe(
            list(self.instruments.values()), tickers, history,
            config=UniverseConfig(top_n_by_volume=self.options.top_n, min_history_bars=1),
        )
        inst_ids = selected.selected_inst_ids
        bars = [
            CandleBar.ONE_DAY,
            CandleBar.FOUR_HOUR,
            CandleBar.ONE_HOUR,
            CandleBar.FIFTEEN_MINUTE,
            CandleBar.FIVE_MINUTE,
        ]
        written = 0
        for inst_id in inst_ids:
            for bar in bars:
                lookback = _BARS_NEEDED[bar] * bar_period_ms(bar)

                def _one(
                    inst_id: str = inst_id,
                    bar: CandleBar = bar,
                    lookback: int = lookback,
                ) -> int:
                    runner = AsyncAdapterRunner(adapter)  # type: ignore[arg-type]
                    with self._session_factory() as session:
                        stats = update_incremental(
                            runner,
                            session,
                            inst_id,
                            bar,
                            lookback_ms=lookback,
                        )
                        session.commit()
                        return stats.upserted_rows

                try:
                    written += await asyncio.to_thread(_one)
                except Exception as exc:  # noqa: BLE001 - 单个周期失败不应中断其余币种
                    logger.warning("采集失败 %s %s: %s（继续其他周期）", inst_id, bar.value, exc)
                    continue
        logger.info("okx 采集完成: %d 行写入, universe=%d", written, len(inst_ids))
        return written

    # -- 输入装配 (M05 InputProvider 的生产实现) ----------------------------
    def _build_inputs_sync(self, close_ts_ms: int) -> ScreenerInputs:
        session = self._session_factory()
        try:
            regimes = []
            divergences = []
            history_bars: dict[str, int] = {}
            for inst_id in self.instruments:
                daily = [
                    c
                    for c in load_candles_between(
                        session, inst_id, CandleBar.ONE_DAY, 0, close_ts_ms - 1
                    )
                    if c.confirmed
                ]
                h4 = [
                    c
                    for c in load_candles_between(
                        session, inst_id, CandleBar.FOUR_HOUR, 0, close_ts_ms - 1
                    )
                    if c.confirmed
                ]
                history_bars[inst_id] = len(daily)
                if len(daily) >= 220:
                    try:
                        regimes.append(classify_regime(inst_id, CandleBar.ONE_DAY, daily))
                    except (InsufficientCandlesError, ValueError) as exc:
                        logger.debug("趋势分类跳过 %s: %s", inst_id, exc)
                if len(h4) >= 60:
                    for sig in detect_divergences(h4):
                        if sig.preliminary or sig.confirmed_ts >= close_ts_ms:
                            continue
                        divergences.append(sig)
            selected = screen_universe(
                list(self.instruments.values()),
                self._current_tickers,
                history_bars,
                config=UniverseConfig(
                    top_n_by_volume=self.options.top_n,
                    min_history_bars=max(1, min(200, min(history_bars.values() or [1]))),
                ),
            )
            keep = set(selected.selected_inst_ids)
            keep.add("BTC-USDT-SWAP")
            regimes = [r for r in regimes if r.inst_id in keep]
            divergences = [d for d in divergences if d.inst_id in keep]
            liquidity = {
                t.inst_id: t.quote_volume_24h
                for t in self._current_tickers
                if t.inst_id in keep
            }
            return ScreenerInputs(regimes=regimes, divergences=divergences, liquidity=liquidity)
        finally:
            session.close()

    @property
    def _current_tickers(self) -> list[Ticker]:
        if self.options.source == "synthetic" or self._adapter is None:
            return _synth_tickers()
        # 本属性只在 asyncio.to_thread 的 worker 线程里被调用, 可安全 asyncio.run
        try:
            return _fetch_tickers_blocking(self._adapter)
        except Exception as exc:  # noqa: BLE001
            logger.warning("ticker 拉取失败, 使用空列表: %s", exc)
            return []

    async def _provide_inputs(self) -> ScreenerInputs:
        close_ts = last_closed_bar_ts(utc_now_ms(), CandleBar.FOUR_HOUR)
        inputs = await asyncio.to_thread(self._build_inputs_sync, close_ts)
        self._last_inputs = inputs
        return inputs

    # -- 策略与风控 ------------------------------------------------------------
    def _build_context(
        self,
        candidate,  # noqa: ANN001
        positions: tuple[Position, ...] = (),
    ) -> StrategyContext | None:
        session = self._session_factory()
        try:
            inst_id = candidate.inst_id
            now = utc_now_ms()
            h1 = [
                c
                for c in load_candles_between(session, inst_id, CandleBar.ONE_HOUR, 0, now)
                if c.confirmed
            ]
            h4 = [
                c
                for c in load_candles_between(session, inst_id, CandleBar.FOUR_HOUR, 0, now)
                if c.confirmed
            ]
            daily = [
                c
                for c in load_candles_between(session, inst_id, CandleBar.ONE_DAY, 0, now)
                if c.confirmed
            ]
            m15 = [
                c
                for c in load_candles_between(
                    session, inst_id, CandleBar.FIFTEEN_MINUTE, 0, now
                )
                if c.confirmed
            ]
            m5 = [
                c
                for c in load_candles_between(session, inst_id, CandleBar.FIVE_MINUTE, 0, now)
                if c.confirmed
            ]
            if len(h1) < 210 or len(h4) < 50 or len(daily) < 2:
                return None
            highs = [float(c.high) for c in h1]
            lows = [float(c.low) for c in h1]
            closes = [float(c.close) for c in h1]
            atr_last = Decimal(str(round(float(atr_series(highs, lows, closes, 14)[-1]), 8)))
            if atr_last <= 0:
                return None
            ma200_1h = sma_series(closes, 200)
            ma200_val = (
                None
                if math.isnan(ma200_1h[-1])
                else Decimal(str(round(float(ma200_1h[-1]), 8)))
            )
            daily_closes = [float(c.close) for c in daily]
            daily_ma200 = sma_series(daily_closes, 200)
            daily_ma200_val = (
                None
                if math.isnan(daily_ma200[-1])
                else Decimal(str(round(float(daily_ma200[-1]), 8)))
            )
            btc_regime = None
            if inst_id != "BTC-USDT-SWAP":
                btc_daily = [
                    c
                    for c in load_candles_between(
                        session, "BTC-USDT-SWAP", CandleBar.ONE_DAY, 0, now
                    )
                    if c.confirmed
                ]
                if len(btc_daily) >= 220:
                    try:
                        btc_regime = classify_regime(
                            "BTC-USDT-SWAP", CandleBar.ONE_DAY, btc_daily
                        ).state
                    except (InsufficientCandlesError, ValueError):
                        btc_regime = None
            now_close = h1[-1].ts_ms + bar_period_ms(CandleBar.ONE_HOUR)
            divergence = self._divergence_for(candidate)
            position = next((item for item in positions if item.inst_id == inst_id), None)
            if position is not None:
                position = position.model_copy(update={"mark_price": h1[-1].close})
            bars_since_entry = (
                sum(1 for candle in h4 if candle.ts_ms >= position.opened_ts_ms)
                if position is not None
                else 0
            )
            return StrategyContext(
                candidate=candidate,
                divergence=divergence,
                trigger_candles=tuple(h1[-6:]),
                atr=atr_last,
                range_candles=tuple(h4[-350:]),
                timeframe_candles={
                    CandleBar.FIVE_MINUTE: tuple(m5[-3000:]),
                    CandleBar.FIFTEEN_MINUTE: tuple(m15[-2000:]),
                    CandleBar.ONE_HOUR: tuple(h1[-500:]),
                    CandleBar.FOUR_HOUR: tuple(h4[-500:]),
                    CandleBar.ONE_DAY: tuple(daily[-500:]),
                },
                ma200=ma200_val,
                btc_regime=btc_regime,
                position=position,
                bars_since_entry=bars_since_entry,
                daily_close=Decimal(str(round(daily_closes[-1], 8))),
                daily_ma200=daily_ma200_val,
                now_ts_ms=now_close,
            )
        except Exception as exc:  # noqa: BLE001
            logger.warning("构建 StrategyContext 失败 %s: %s", candidate.inst_id, exc)
            return None
        finally:
            session.close()

    def _divergence_for(self, candidate):  # noqa: ANN001, ANN202
        inputs = self._last_inputs
        if inputs is None:
            return None
        wanted = candidate.divergence_id
        if not wanted:
            return None
        for div in inputs.divergences:
            if derive_divergence_id(div) == wanted:
                return div
        return None

    def _sync_pnl_tracking(self, now_ms: int) -> tuple[Decimal, Decimal, Decimal, Decimal]:
        """计算当前有效权益、当日/本周盈亏及历史峰值权益，并按北京时间滚动基线。"""

        if self.options.dry_run or self._gateway is None:
            upl = sum(
                (item.upl for item in self.paper_broker.list_positions()),
                Decimal("0"),
            )
            effective_equity = max(Decimal("0.01"), self._equity + self._paper_realized_pnl + upl)
        else:
            effective_equity = max(Decimal("0.01"), self._equity)

        tz_name = self.settings.timeframes.daily_close_tz or "Asia/Shanghai"
        try:
            tz = ZoneInfo(tz_name)
        except Exception:  # noqa: BLE001
            tz = ZoneInfo("Asia/Shanghai")
        local_dt = datetime.fromtimestamp(max(0, now_ms) / 1000, tz=UTC).astimezone(tz)
        day_key = local_dt.strftime("%Y-%m-%d")
        iso_year, iso_week, _ = local_dt.isocalendar()
        week_key = f"{iso_year}-W{iso_week:02d}"

        tracking = self._live_state.setdefault("risk_tracking", {})
        changed = False
        if tracking.get("day_key") != day_key or "day_start_equity" not in tracking:
            tracking["day_key"] = day_key
            tracking["day_start_equity"] = str(effective_equity)
            changed = True
        if tracking.get("week_key") != week_key or "week_start_equity" not in tracking:
            tracking["week_key"] = week_key
            tracking["week_start_equity"] = str(effective_equity)
            changed = True
        try:
            prev_peak = Decimal(str(tracking.get("peak_equity", effective_equity)))
        except Exception:  # noqa: BLE001
            prev_peak = effective_equity
        peak_equity = max(prev_peak, effective_equity)
        if str(peak_equity) != str(tracking.get("peak_equity")):
            tracking["peak_equity"] = str(peak_equity)
            changed = True
        if changed:
            try:
                self._save_live_state()
            except OSError:
                pass

        day_start = Decimal(str(tracking["day_start_equity"]))
        week_start = Decimal(str(tracking["week_start_equity"]))
        daily_pnl = effective_equity - day_start
        weekly_pnl = effective_equity - week_start
        return effective_equity, daily_pnl, weekly_pnl, peak_equity

    def _build_market_risk_context(self, inst_id: str, now_ms: int) -> MarketRiskContext:
        """汇总 BTC 趋势、近 24H 背离、1H 急涨急跌与不利资金费率上下文。"""

        btc_id = "BTC-USDT-SWAP"
        btc_regime = None
        btc_bear_recent = False
        btc_bull_recent = False
        inputs = self._last_inputs
        if inputs is not None:
            for reg in inputs.regimes:
                if reg.inst_id == btc_id:
                    btc_regime = reg.state
                    break
            cutoff_ms = now_ms - 24 * 60 * 60 * 1000
            for div in inputs.divergences:
                if div.inst_id != btc_id or div.preliminary:
                    continue
                if cutoff_ms <= div.confirmed_ts <= now_ms:
                    if div.kind in (DivergenceKind.BEAR_REGULAR, DivergenceKind.BEAR_HIDDEN):
                        btc_bear_recent = True
                    elif div.kind in (DivergenceKind.BULL_REGULAR, DivergenceKind.BULL_HIDDEN):
                        btc_bull_recent = True

        btc_one_hour_return: Decimal | None = None
        btc_move_ts_ms: int | None = None
        btc_h1 = self._recent_candles(btc_id, CandleBar.ONE_HOUR, limit=2)
        if btc_h1:
            latest = btc_h1[-1]
            base_price = btc_h1[-2].close if len(btc_h1) >= 2 else latest.open
            if base_price > 0:
                btc_one_hour_return = (latest.close - base_price) / base_price
                btc_move_ts_ms = latest.ts_ms + bar_period_ms(CandleBar.ONE_HOUR)

        return MarketRiskContext(
            btc_regime=btc_regime,
            btc_bear_divergence_recent=btc_bear_recent,
            btc_bull_divergence_recent=btc_bull_recent,
            btc_one_hour_return=btc_one_hour_return,
            btc_move_ts_ms=btc_move_ts_ms,
            funding_rate=self._funding_rates.get(inst_id, Decimal("0")),
        )

    async def strategy_and_risk_cycle(self, record) -> None:  # noqa: ANN001
        self._reload_strategies_if_needed()
        inputs = self._last_inputs
        if inputs is None:
            return
        if not self.options.dry_run and self._gateway is not None:
            await self._refresh_live_positions()
        contexts: list[StrategyContext] = []
        positions = self._positions_for_risk()
        for cand in record.candidates:
            ctx = self._build_context(cand, positions)
            if ctx is not None:
                contexts.append(ctx)
        signals = select_signals(self.strategies, contexts)
        logger.info(
            "策略周期: candidates=%d contexts=%d signals=%d strategies=%s live=%s",
            len(record.candidates), len(contexts), len(signals),
            [s.name for s in self.strategies],
            not self.options.dry_run,
        )
        for signal in signals:
            current_positions = self._positions_for_risk()
            strategy = self._strategy_for(signal.strategy_name)
            position_pct, position_multiplier, leverage = self._sizing_params(strategy)
            effective_equity, daily_pnl, weekly_pnl, peak_equity = self._sync_pnl_tracking(
                signal.created_ts_ms
            )
            market_ctx = self._build_market_risk_context(signal.inst_id, signal.created_ts_ms)
            request = RiskRequest(
                signal=signal,
                equity=effective_equity,
                instrument=self.instruments.get(signal.inst_id),
                positions=current_positions,
                pending_orders=(),
                ts_ms=signal.created_ts_ms,
                daily_pnl=daily_pnl,
                weekly_pnl=weekly_pnl,
                peak_equity=peak_equity,
                market=market_ctx,
                position_pct=position_pct,
                position_multiplier=position_multiplier,
                leverage=leverage,
            )
            decision = self.risk_manager.evaluate(request)
            position = next(
                (item for item in current_positions if item.inst_id == signal.inst_id),
                None,
            )
            if signal.action is not SignalAction.OPEN and position is not None:
                decision = decision.model_copy(update={"qty": position.size})
            logger.info(
                "风控裁决 %s %s %s approved=%s rule=%s qty=%s",
                signal.strategy_name, signal.inst_id, signal.action.value,
                decision.approved, decision.rule, decision.qty,
            )
            status: str | None = None
            if decision.approved:
                if self.options.dry_run or self._gateway is None:
                    status = self._apply_paper_signal(signal, decision, position)
                elif signal.action is SignalAction.OPEN:
                    status = await self._execute_live_open(signal, decision)
                elif position is not None:
                    status = await self._execute_live_management(signal, position)
                else:
                    logger.warning("管理信号找不到真实持仓: %s", signal.signal_id)
                    status = "REJECTED"
            self._persist_signal(signal, decision, status=status)

    def _strategy_for(self, name: str) -> BaseStrategy | None:
        return next((item for item in self.strategies if item.name == name), None)

    @staticmethod
    def _sizing_params(
        strategy: BaseStrategy | None,
    ) -> tuple[Decimal | None, Decimal, Decimal]:
        if strategy is None or "position_pct" not in strategy.params:
            return None, Decimal("1"), Decimal("1")
        try:
            pct = Decimal(str(strategy.params["position_pct"]))
            multiplier = Decimal(str(strategy.params.get("position_multiplier", 1)))
            leverage = Decimal(str(strategy.params.get("leverage", 1)))
        except (ArithmeticError, ValueError):
            return None, Decimal("1"), Decimal("1")
        return pct, multiplier, leverage

    def _apply_paper_signal(self, signal, decision, position) -> str:  # noqa: ANN001
        """把已批准信号落到内部模拟盘，返回写入数据库的状态。"""

        if signal.action is SignalAction.OPEN:
            if decision.qty <= 0:
                return "REJECTED"
            opened = self.paper_broker.open_position(
                signal=signal,
                qty=decision.qty,
                price=signal.price,
                stop_loss=signal.stop_loss,
            )
            if opened is None:
                logger.warning("模拟开仓失败(缺少合约信息): %s", signal.inst_id)
                return "REJECTED"
            logger.info(
                "模拟开仓完成 %s %s qty=%s price=%s stop=%s",
                signal.strategy_name,
                signal.inst_id,
                decision.qty,
                signal.price,
                signal.stop_loss,
            )
            return "FILLED"

        if position is None:
            logger.warning("模拟持仓管理信号找不到持仓: %s", signal.inst_id)
            return "REJECTED"

        pos_side = PositionSide(signal.side.value)
        if signal.action is SignalAction.MOVE_STOP:
            if signal.stop_loss is None:
                return "REJECTED"
            updated = self.paper_broker.update_stop(
                signal.inst_id, pos_side, signal.stop_loss
            )
            if updated:
                logger.info(
                    "模拟移动止损 %s %s -> %s",
                    signal.inst_id,
                    pos_side.value,
                    signal.stop_loss,
                )
            return "MANAGED" if updated else "REJECTED"

        if signal.action in (SignalAction.CLOSE, SignalAction.REDUCE):
            pnl = self.paper_broker.close_position(signal.inst_id, pos_side, signal.price)
            if pnl is not None:
                self._paper_realized_pnl += pnl
            logger.info(
                "模拟平仓完成 %s %s price=%s realized_pnl=%s",
                signal.inst_id,
                pos_side.value,
                signal.price,
                pnl,
            )
            return "CLOSED"
        return "PENDING"

    # -- 真实 OKX 模拟盘执行与持仓管理 -------------------------------------
    def _positions_for_risk(self) -> tuple[Position, ...]:
        if self.options.dry_run or self._gateway is None:
            return tuple(self.paper_broker.list_positions())
        return tuple(self._live_positions)

    async def _refresh_live_positions(self) -> None:
        if self._gateway is None:
            return
        try:
            positions = await self._gateway.fetch_positions()
        except Exception as exc:  # noqa: BLE001 - 读持仓失败不阻断行情主链路
            logger.warning("读取 OKX 持仓失败: %s", exc)
            return
        active_keys: set[str] = set()
        enriched: list[Position] = []
        for position in positions:
            key = self._position_key(position.inst_id, position.pos_side)
            active_keys.add(key)
            owner = self._live_state["owners"].get(key, "external")
            enriched.append(position.model_copy(update={"strategy": owner}))
        stale = set(self._live_state["owners"]) - active_keys
        stale |= set(self._live_state["protections"]) - active_keys
        for key in stale:
            self._live_state["owners"].pop(key, None)
            self._live_state["protections"].pop(key, None)
        self._live_positions = enriched
        if stale:
            self._save_live_state()

    async def _sync_live_protections(self) -> None:
        """从 OKX 条件单中恢复当前止损价与 algoId。"""

        if self._adapter is None or self._gateway is None:
            return
        list_fn = getattr(self._adapter, "list_pending_algo_orders", None)
        if list_fn is None:
            return
        try:
            algos = await list_fn()
        except Exception as exc:  # noqa: BLE001
            logger.debug("读取条件保护单失败: %s", exc)
            return
        changed = False
        for position in self._live_positions:
            key = self._position_key(position.inst_id, position.pos_side)
            candidates = [
                item
                for item in algos
                if str(item.get("instId")) == position.inst_id
                and str(item.get("posSide")) == position.pos_side.value
                and item.get("slTriggerPx")
            ]
            if not candidates:
                if key in self._live_state["protections"]:
                    self._live_state["protections"].pop(key, None)
                    changed = True
                continue
            item = candidates[-1]
            self._live_state["protections"][key] = {
                "algo_id": str(item.get("algoId") or ""),
                "stop": str(item.get("slTriggerPx")),
            }
            changed = True
        if changed:
            self._save_live_state()

    async def _execute_live_open(self, signal, decision) -> str:  # noqa: ANN001
        """真实模拟盘开仓：下单 → 等待持仓 → 挂保护止损。"""

        if self._gateway is None or self._adapter is None:
            logger.warning("真实执行缺少 OKX 网关，订单仅生成未提交: %s", signal.signal_id)
            return "REJECTED"
        instrument = self.instruments.get(signal.inst_id)
        if instrument is None:
            logger.warning("真实执行缺少合约信息: %s", signal.inst_id)
            return "REJECTED"
        strategy = self._strategy_for(signal.strategy_name)
        _, _, leverage = self._sizing_params(strategy)
        try:
            await self._adapter.set_leverage(
                signal.inst_id,
                int(leverage),
                "isolated",
                pos_side=signal.side.value,
            )
        except Exception as exc:  # noqa: BLE001 - 杠杆设置失败不阻断下单
            logger.warning("设置杠杆失败 %s: %s", signal.inst_id, exc)

        order = self.oms.build_order_request(signal, decision, instrument)
        self._seq += 1
        prefix = signal.strategy_name.upper()[:8]
        order = order.model_copy(
            update={"cl_ord_id": build_client_order_id(prefix, signal.created_ts_ms, self._seq)}
        )
        ack = await self.oms.submit(order)
        logger.info(
            "真实模拟盘订单已提交: clOrdId=%s ordId=%s state=%s qty=%s",
            ack.cl_ord_id,
            ack.ord_id,
            ack.state.value,
            order.size,
        )
        if ack.state is OrderState.REJECTED:
            return "REJECTED"

        position: Position | None = None
        for _ in range(20):
            await asyncio.sleep(0.5)
            try:
                positions = await self._gateway.fetch_positions()
            except Exception:  # noqa: BLE001
                continue
            position = next(
                (
                    item
                    for item in positions
                    if item.inst_id == signal.inst_id
                    and item.pos_side is PositionSide(signal.side.value)
                    and item.size > 0
                ),
                None,
            )
            if position is not None:
                break
        if position is None:
            logger.warning("订单已提交但暂未检测到持仓: %s", ack.cl_ord_id)
            return "SUBMITTED"

        key = self._position_key(position.inst_id, position.pos_side)
        self._live_state["owners"][key] = signal.strategy_name
        protection_error: str | None = None
        if signal.stop_loss is not None:
            for attempt in range(2):
                try:
                    algo_ids = await self._gateway.place_protection_order(
                        ProtectionRequest(
                            source_cl_ord_id=order.cl_ord_id,
                            inst_id=position.inst_id,
                            pos_side=position.pos_side,
                            size=position.size,
                            stop_loss=signal.stop_loss,
                            take_profits=tuple(signal.take_profits),
                            mode="demo",
                        )
                    )
                    self._live_state["protections"][key] = {
                        "algo_id": algo_ids.split(",")[0],
                        "stop": str(signal.stop_loss),
                    }
                    protection_error = None
                    break
                except Exception as exc:  # noqa: BLE001
                    protection_error = str(exc)
                    logger.error(
                        "真实仓位保护单创建失败(第 %d/2 次) %s: %s",
                        attempt + 1,
                        signal.inst_id,
                        exc,
                    )
                    if attempt == 0:
                        await asyncio.sleep(0.5)
            if protection_error is not None:
                self.risk_manager.stop_opening(
                    f"保护单创建失败已锁定开仓: {signal.inst_id} ({protection_error})"
                )
                logger.critical(
                    "保护单连续创建失败，已自动锁定新开仓，请立即检查持仓 %s: %s",
                    signal.inst_id,
                    protection_error,
                )
        self._save_live_state()
        await self._refresh_live_positions()
        logger.info(
            "真实模拟盘开仓完成 %s %s size=%s avg=%s stop=%s%s",
            signal.strategy_name,
            signal.inst_id,
            position.size,
            position.avg_price,
            signal.stop_loss,
            "" if protection_error is None else f" (保护单异常: {protection_error})",
        )
        return "FILLED"

    async def _execute_live_management(self, signal, position: Position) -> str:  # noqa: ANN001
        if signal.action is SignalAction.MOVE_STOP:
            if signal.stop_loss is None:
                return "REJECTED"
            ok = await self._replace_live_protection(
                position.inst_id,
                position.pos_side,
                position.size,
                signal.stop_loss,
                signal.signal_id,
            )
            return "MANAGED" if ok else "REJECTED"
        if signal.action in (SignalAction.CLOSE, SignalAction.REDUCE):
            await self._close_live_position(position, signal.reason)
            return "CLOSED"
        return "PENDING"

    async def _replace_live_protection(
        self,
        inst_id: str,
        pos_side: PositionSide,
        size: Decimal,
        stop_loss: Decimal,
        source_id: str,
    ) -> bool:
        """先挂新保护止损单、确认成功后再撤销旧单，杜绝无止损裸奔窗口。"""

        if self._gateway is None or self._adapter is None:
            return False
        key = self._position_key(inst_id, pos_side)
        old = self._live_state["protections"].get(key, {})
        old_algo_id = old.get("algo_id")
        try:
            algo_ids = await self._gateway.place_protection_order(
                ProtectionRequest(
                    source_cl_ord_id=source_id[:32],
                    inst_id=inst_id,
                    pos_side=pos_side,
                    size=size,
                    stop_loss=stop_loss,
                    take_profits=(),
                    mode="demo",
                )
            )
        except Exception as exc:  # noqa: BLE001
            logger.error("挂设新保护单失败，保留原有止损单保护 %s: %s", inst_id, exc)
            return False

        new_algo_id = algo_ids.split(",")[0]
        self._live_state["protections"][key] = {
            "algo_id": new_algo_id,
            "stop": str(stop_loss),
        }
        self._save_live_state()

        if old_algo_id and old_algo_id != new_algo_id:
            cancel_fn = getattr(self._adapter, "cancel_algo_order", None)
            if cancel_fn is not None:
                try:
                    await cancel_fn(inst_id, old_algo_id)
                except Exception as exc:  # noqa: BLE001
                    logger.warning(
                        "新保护单已生效，但撤销旧保护单失败 %s %s: %s",
                        inst_id,
                        old_algo_id,
                        exc,
                    )

        logger.info("真实移动止损更新 %s %s -> %s", inst_id, pos_side.value, stop_loss)
        return True

    async def _close_live_position(self, position: Position, reason: str) -> None:
        if self._gateway is None or self._adapter is None:
            return
        key = self._position_key(position.inst_id, position.pos_side)
        algo_id = self._live_state["protections"].get(key, {}).get("algo_id")
        if algo_id:
            cancel_fn = getattr(self._adapter, "cancel_algo_order", None)
            if cancel_fn is not None:
                try:
                    await cancel_fn(position.inst_id, algo_id)
                except Exception:  # noqa: BLE001
                    pass
        self._seq += 1
        order = OrderRequest(
            cl_ord_id=build_client_order_id("CLOSE", utc_now_ms(), self._seq),
            inst_id=position.inst_id,
            # OKX 适配器按“持仓方向 + reduceOnly”决定买卖方向，不能在这里先取反。
            side=position.pos_side,
            pos_side=position.pos_side,
            order_type=OrderType.MARKET,
            size=position.size,
            reduce_only=True,
            mode="demo",
        )
        try:
            ack = await self._gateway.place_order(order)
            logger.info(
                "真实模拟盘平仓已提交 %s %s size=%s ordId=%s reason=%s",
                position.inst_id,
                position.pos_side.value,
                position.size,
                ack.ord_id,
                reason,
            )
        except Exception as exc:  # noqa: BLE001
            logger.error("真实平仓失败 %s: %s", position.inst_id, exc)
            return
        self._live_state["owners"].pop(key, None)
        self._live_state["protections"].pop(key, None)
        self._save_live_state()
        await asyncio.sleep(0.5)
        await self._refresh_live_positions()

    async def _manage_live_positions(self) -> None:
        """对真实模拟盘 MHD 持仓执行 ATR 移动止损。"""

        if self.options.dry_run or self._gateway is None:
            return
        mhd = self._strategy_for("MHD")
        if mhd is None:
            return
        try:
            atr_mult = Decimal(str(mhd.params["atr_mult"]))
            atr_period = int(mhd.params["atr_period"])
        except (KeyError, ArithmeticError, ValueError):
            return
        bar = self._mhd_management_bar(mhd)
        await self._refresh_live_positions()
        await self._sync_live_protections()
        for position in list(self._live_positions):
            if position.strategy != "MHD":
                continue
            candles = self._recent_candles(position.inst_id, bar)
            if len(candles) < max(20, atr_period + 2):
                continue
            highs = [float(candle.high) for candle in candles]
            lows = [float(candle.low) for candle in candles]
            closes = [float(candle.close) for candle in candles]
            atr_values = atr_series(highs, lows, closes, atr_period)
            if not math.isfinite(float(atr_values[-1])) or atr_values[-1] <= 0:
                continue
            atr_last = Decimal(str(float(atr_values[-1])))
            key = self._position_key(position.inst_id, position.pos_side)
            current_stop = self._live_state["protections"].get(key, {}).get("stop")
            current_stop_d = Decimal(current_stop) if current_stop else position.stop_loss
            since_entry = [
                candle for candle in candles if candle.ts_ms >= position.opened_ts_ms
            ] or [candles[-1]]
            mark = position.mark_price
            if position.pos_side is PositionSide.LONG:
                reference = max(candle.high for candle in since_entry)
                if current_stop_d is not None and mark <= current_stop_d:
                    await self._close_live_position(position, "真实 ATR 止损触发")
                    continue
                candidate = trailing_stop(
                    position.pos_side, reference, atr_last, atr_mult, current_stop_d
                )
                if candidate > 0 and (
                    current_stop_d is None or candidate > current_stop_d
                ):
                    await self._replace_live_protection(
                        position.inst_id,
                        position.pos_side,
                        position.size,
                        candidate,
                        f"MHD-TRAIL-{position.inst_id}-{int(mark)}",
                    )
            else:
                reference = min(candle.low for candle in since_entry)
                if current_stop_d is not None and mark >= current_stop_d:
                    await self._close_live_position(position, "真实 ATR 止损触发")
                    continue
                candidate = trailing_stop(
                    position.pos_side, reference, atr_last, atr_mult, current_stop_d
                )
                if candidate > 0 and (
                    current_stop_d is None or candidate < current_stop_d
                ):
                    await self._replace_live_protection(
                        position.inst_id,
                        position.pos_side,
                        position.size,
                        candidate,
                        f"MHD-TRAIL-{position.inst_id}-{int(mark)}",
                    )

    # -- 运行时维护：参数热更新、模拟仓位调仓与 ATR 移动止损 ------------------
    async def maintenance_cycle(self) -> None:
        """30 秒运行一次：检查参数变更、同步权益、维护真实或纸面仓位。"""

        self._reload_strategies_if_needed()
        await self._refresh_equity()
        if self.options.dry_run or self._gateway is None:
            self._apply_runtime_position_changes()
            self._manage_paper_positions()
        else:
            await self._manage_live_positions()

    async def _refresh_equity(self) -> None:
        if self._adapter is None:
            return
        now = utc_now_ms()
        if now - self._last_equity_sync_ms < 60_000:
            return
        self._last_equity_sync_ms = now
        try:
            balance = await self._adapter.fetch_balance()
            usdt = balance.details.get("USDT")
            equity = usdt.equity if usdt is not None else balance.total_equity_usd
            if equity > 0:
                self._equity = equity
        except Exception as exc:  # noqa: BLE001 - 权益刷新失败不阻断主循环
            logger.debug("权益刷新失败: %s", exc)

    def _apply_runtime_position_changes(self) -> None:
        """前端修改 position_pct / position_multiplier 后，调仓现有模拟仓位。"""

        mhd = self._strategy_for("MHD")
        if mhd is None:
            return
        pct, multiplier, leverage = self._sizing_params(mhd)
        if pct is None:
            return
        signature = (pct, multiplier, leverage)
        if self._applied_sizing == signature:
            return
        bar = self._mhd_management_bar(mhd)
        positions = [
            item for item in self.paper_broker.list_positions() if item.strategy == "MHD"
        ]
        for position in positions:
            candles = self._recent_candles(position.inst_id, bar)
            if not candles:
                continue
            price = candles[-1].close
            target = self.paper_broker.target_size(
                equity=self._equity,
                position_pct=pct,
                position_multiplier=multiplier,
                leverage=leverage,
                price=price,
                inst_id=position.inst_id,
            )
            if target != position.size:
                updated = self.paper_broker.rebalance(
                    inst_id=position.inst_id,
                    pos_side=position.pos_side,
                    target_size=target,
                    price=price,
                )
                logger.info(
                    "模拟仓位按新参数调整 %s %s: %s -> %s 张 (pct=%s, multiplier=%s, leverage=%s)",
                    position.inst_id,
                    position.pos_side.value,
                    position.size,
                    None if updated is None else updated.size,
                    pct,
                    multiplier,
                    leverage,
                )
        self._applied_sizing = signature

    def _manage_paper_positions(self) -> None:
        """对 MHD 模拟持仓执行 ATR 移动止损与止损触发平仓。"""

        mhd = self._strategy_for("MHD")
        if mhd is None:
            return
        try:
            atr_mult = Decimal(str(mhd.params["atr_mult"]))
            atr_period = int(mhd.params["atr_period"])
        except (KeyError, ArithmeticError, ValueError):
            return
        bar = self._mhd_management_bar(mhd)
        for position in self.paper_broker.list_positions():
            if position.strategy != "MHD":
                continue
            candles = self._recent_candles(position.inst_id, bar)
            if len(candles) < max(20, atr_period + 2):
                continue
            highs = [float(candle.high) for candle in candles]
            lows = [float(candle.low) for candle in candles]
            closes = [float(candle.close) for candle in candles]
            atr_values = atr_series(highs, lows, closes, atr_period)
            if not math.isfinite(float(atr_values[-1])) or atr_values[-1] <= 0:
                continue
            mark = candles[-1].close
            atr_last = Decimal(str(float(atr_values[-1])))
            since_entry = [
                candle for candle in candles if candle.ts_ms >= position.opened_ts_ms
            ] or [candles[-1]]
            self.paper_broker.update_mark(position.inst_id, position.pos_side, mark)
            if position.pos_side is PositionSide.LONG:
                reference = max(candle.high for candle in since_entry)
                if position.stop_loss is not None and mark <= position.stop_loss:
                    pnl = self.paper_broker.close_position(
                        position.inst_id, position.pos_side, mark
                    )
                    if pnl is not None:
                        self._paper_realized_pnl += pnl
                    logger.info(
                        "模拟止损触发 %s long price=%s stop=%s pnl=%s",
                        position.inst_id,
                        mark,
                        position.stop_loss,
                        pnl,
                    )
                    continue
                candidate = trailing_stop(
                    position.pos_side, reference, atr_last, atr_mult, position.stop_loss
                )
                if candidate > 0 and (
                    position.stop_loss is None or candidate > position.stop_loss
                ):
                    self.paper_broker.update_stop(
                        position.inst_id, position.pos_side, candidate
                    )
                    logger.info(
                        "模拟移动止损更新 %s long -> %s", position.inst_id, candidate
                    )
            else:
                reference = min(candle.low for candle in since_entry)
                if position.stop_loss is not None and mark >= position.stop_loss:
                    pnl = self.paper_broker.close_position(
                        position.inst_id, position.pos_side, mark
                    )
                    if pnl is not None:
                        self._paper_realized_pnl += pnl
                    logger.info(
                        "模拟止损触发 %s short price=%s stop=%s pnl=%s",
                        position.inst_id,
                        mark,
                        position.stop_loss,
                        pnl,
                    )
                    continue
                candidate = trailing_stop(
                    position.pos_side, reference, atr_last, atr_mult, position.stop_loss
                )
                if candidate > 0 and (
                    position.stop_loss is None or candidate < position.stop_loss
                ):
                    self.paper_broker.update_stop(
                        position.inst_id, position.pos_side, candidate
                    )
                    logger.info(
                        "模拟移动止损更新 %s short -> %s", position.inst_id, candidate
                    )

    @staticmethod
    def _mhd_management_bar(mhd: BaseStrategy | None) -> CandleBar:
        """解析 MHD 策略对应的持仓维护周期，确保与开仓周期一致（AUTO 默认 1H）。"""

        if mhd is None:
            return CandleBar.ONE_HOUR
        raw = str(mhd.params.get("timeframe", "1H")).strip().upper()
        mapping = {
            "5M": CandleBar.FIVE_MINUTE,
            "15M": CandleBar.FIFTEEN_MINUTE,
            "1H": CandleBar.ONE_HOUR,
            "4H": CandleBar.FOUR_HOUR,
            "1D": CandleBar.ONE_DAY,
            "AUTO": CandleBar.ONE_HOUR,
        }
        return mapping.get(raw, CandleBar.ONE_HOUR)

    def _active_trigger_bar(self) -> CandleBar:
        """决定主循环采集与触发策略的最小收盘周期。"""

        mhd = self._strategy_for("MHD")
        if mhd is None:
            return CandleBar.ONE_HOUR
        raw = str(mhd.params.get("timeframe", "1H")).strip().upper()
        if raw == "5M" or raw == "AUTO":
            return CandleBar.FIVE_MINUTE
        if raw == "15M":
            return CandleBar.FIFTEEN_MINUTE
        return CandleBar.ONE_HOUR

    def _recent_candles(self, inst_id: str, bar: CandleBar, limit: int = 350) -> list:
        session = self._session_factory()
        try:
            now = utc_now_ms()
            candles = [
                candle
                for candle in load_candles_between(session, inst_id, bar, 0, now)
                if candle.confirmed
            ]
            return candles[-limit:]
        finally:
            session.close()

    def _recent_four_hour_candles(self, inst_id: str, limit: int = 350) -> list:
        return self._recent_candles(inst_id, CandleBar.FOUR_HOUR, limit=limit)

    def _persist_signal(self, signal, decision, *, status: str | None = None) -> None:  # noqa: ANN001
        """把策略信号与风控裁决落库，供 API / 前端读取（幂等 upsert）。"""

        created_at = datetime.fromtimestamp(signal.created_ts_ms / 1000, tz=UTC)
        final_status = status or ("PENDING" if decision.approved else "REJECTED")
        try:
            with self._session_factory() as session:
                session.merge(
                    StrategySignalModel(
                        id=signal.signal_id,
                        strategy=signal.strategy_name,
                        inst_id=signal.inst_id,
                        side=signal.side.value,
                        action=signal.action.value,
                        price=signal.price,
                        stop_loss=signal.stop_loss,
                        take_profits=[
                            {"price": str(tp.price), "fraction": str(tp.fraction)}
                            for tp in signal.take_profits
                        ],
                        reason=signal.reason,
                        status=final_status,
                        created_at=created_at,
                    )
                )
                session.merge(
                    RiskDecisionModel(
                        id=f"{signal.signal_id}:risk",
                        signal_id=signal.signal_id,
                        approved=decision.approved,
                        rule=decision.rule,
                        detail=decision.detail,
                        qty=decision.qty,
                        created_at=created_at,
                    )
                )
                session.commit()
        except Exception as exc:  # noqa: BLE001 - 落库失败不得中断交易主链路
            logger.warning("信号落库失败 %s: %s", signal.signal_id, exc)

    async def _submit_order(self, signal, decision) -> None:  # noqa: ANN001
        instrument = self.instruments[signal.inst_id]
        order = self.oms.build_order_request(signal, decision, instrument)
        self._seq += 1
        prefix = signal.strategy_name.upper()[:8]
        order = order.model_copy(
            update={"cl_ord_id": build_client_order_id(prefix, signal.created_ts_ms, self._seq)}
        )
        if self._gateway is None:
            logger.warning("未配置 OKX 私有凭证，订单仅生成未提交: %s", order.cl_ord_id)
            return
        strategy = self._strategy_for(signal.strategy_name)
        _, _, leverage = self._sizing_params(strategy)
        if leverage >= 1:
            await self._gateway.set_leverage(signal.inst_id, int(leverage), "isolated")
        ack = await self.oms.submit(order)
        logger.info(
            "订单已提交 OKX: clOrdId=%s ordId=%s state=%s qty=%s",
            ack.cl_ord_id,
            ack.ord_id,
            ack.state.value,
            order.size,
        )

    # -- 主循环 ------------------------------------------------------------
    async def run(self) -> None:
        await self.initialize()
        service = ScreenerService(
            store=self._screener_store,
            input_provider=self._provide_inputs,
            config=ScreenerConfig(),
        )
        scheduler = ScreenerScheduler(service, bar=CandleBar.FOUR_HOUR)
        await self.collect_once()
        if self.options.once:
            record = await scheduler.run_manual()
            logger.info(
                "手动选币完成 run_id=%s universe=%d candidates=%d",
                record.run_id, record.universe_size, len(record.candidates),
            )
            await self.strategy_and_risk_cycle(record)
            return
        logger.info("进入常驻循环 interval=%.0fs (Ctrl+C 退出)", self.options.interval_sec)
        # 因子可按 1H 运行；4H 选币记录只负责提供候选池，策略周期按 1H 收盘触发。
        initial_record = await scheduler.run_manual()
        self._last_record = initial_record
        last_record_run_id = initial_record.run_id
        logger.info(
            "初始选币完成 run_id=%s candidates=%d",
            initial_record.run_id,
            len(initial_record.candidates),
        )
        await self.strategy_and_risk_cycle(initial_record)
        trigger_bar = self._active_trigger_bar()
        last_trigger_ts = last_closed_bar_ts(utc_now_ms(), trigger_bar)
        while True:
            try:
                await self.maintenance_cycle()
                now = utc_now_ms()
                record = await scheduler.poll(now)
                if record is not None and record.run_id != last_record_run_id:
                    self._last_record = record
                    last_record_run_id = record.run_id
                    logger.info(
                        "选币完成 run_id=%s candidates=%d",
                        record.run_id,
                        len(record.candidates),
                    )
                next_trigger_bar = self._active_trigger_bar()
                if next_trigger_bar != trigger_bar:
                    trigger_bar = next_trigger_bar
                    last_trigger_ts = last_closed_bar_ts(now, trigger_bar)
                current_trigger = last_closed_bar_ts(now, trigger_bar)
                if self._last_record is not None and current_trigger != last_trigger_ts:
                    # 先采集刚收盘周期 K 线，再触发策略信号与持仓维护。
                    await self.collect_once()
                    await self.strategy_and_risk_cycle(self._last_record)
                    await self.maintenance_cycle()
                    last_trigger_ts = current_trigger
            except asyncio.CancelledError:
                raise
            except Exception:  # noqa: BLE001
                logger.exception("调度周期失败, 将在下一轮重试")
            await asyncio.sleep(self.options.interval_sec)


def _fetch_tickers_blocking(adapter) -> list[Ticker]:  # noqa: ANN001
    """在 worker 线程里自建事件循环拉取 ticker (供同步装配上下文使用)。"""
    import asyncio as _aio

    return _aio.run(adapter.fetch_tickers(InstrumentType.SWAP))


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="dquant.scheduler.engine",
        description="DivergenceQuant 全链路主进程",
    )
    parser.add_argument("--source", choices=["synthetic", "okx"], default="synthetic")
    parser.add_argument("--db", default=DEFAULT_DB_PATH)
    parser.add_argument("--config", default=None)
    parser.add_argument("--top-n", type=int, default=8)
    parser.add_argument("--interval", type=float, default=30.0)
    parser.add_argument("--once", action="store_true", help="只跑一轮选币+策略+风控后退出")
    parser.add_argument(
        "--strategies",
        default=None,
        help="覆盖 config 的策略选择, 逗号分隔, 如: S1 或 S1,S2",
    )
    parser.add_argument("--execute", action="store_true", help="解除 dry-run (仍受 OMS/网关限制)")
    parser.add_argument("--seed", type=int, default=7)
    args = parser.parse_args(argv)

    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    options = EngineOptions(
        source=args.source,
        dry_run=not args.execute,
        db_path=args.db,
        once=args.once,
        interval_sec=args.interval,
        config_path=args.config,
        top_n=args.top_n,
        seed=args.seed,
        strategies=(
            [name.strip() for name in args.strategies.split(",")]
            if args.strategies
            else None
        ),
    )
    engine = TradingEngine(options)
    try:
        asyncio.run(engine.run())
    except KeyboardInterrupt:
        logger.info("收到退出信号")
    return 0


if __name__ == "__main__":
    sys.exit(main())
