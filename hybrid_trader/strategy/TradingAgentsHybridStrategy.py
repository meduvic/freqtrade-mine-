"""TradingAgents + technical-rules strategy for Freqtrade Backtest/Dry Run.

TradingAgents is a research layer only. It never receives exchange credentials
and this file never calls an exchange or submits an order itself. Freqtrade is
the only component that can turn the resulting columns into orders.

Copy this file, HybridStrategy.py, and tradingagents_signal_store.py into the
same Freqtrade strategy directory. The signal file is loaded and validated on
startup and refreshed when its mtime/size changes.
"""

from __future__ import annotations

import os
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from pandas import DataFrame

from freqtrade.enums import RunMode
from freqtrade.exceptions import OperationalException
from freqtrade.exchange import timeframe_to_minutes

from HybridStrategy import HybridStrategy
from tradingagents_signal_store import (
    SignalError,
    load_signal_file,
    signal_for_candle,
)


class TradingAgentsHybridStrategy(HybridStrategy):
    """Require both technical confirmation and a validated research signal.

    Entry is deliberately fail-closed: missing/invalid signal data or a missing
    AI buy signal suppresses new entries. Technical exits and stop-loss remain
    active so risk controls are not disabled when the AI layer is unavailable.
    Live mode is rejected rather than merely relying on a CLI flag.
    """

    # Inherited from HybridStrategy: timeframe, indicators, RSI/MACD rules,
    # stop-loss, ROI, order types, and process_only_new_candles.
    max_open_trades = 3

    def __init__(self, config: dict[str, Any]) -> None:
        self._assert_safe_runmode(config)
        super().__init__(config)
        self._signals: list[dict[str, Any]] = []
        self._applied_signals: set[tuple[str, str]] = set()
        self._signal_signature: tuple[int, int] | None = None
        self._signal_path = self._resolve_signal_path(config)
        self._max_age_minutes = self._positive_env(
            "NABD_SIGNAL_MAX_AGE_MINUTES", 30.0
        )
        self._min_confidence = self._confidence_env()

    @staticmethod
    def _assert_safe_runmode(config: dict[str, Any]) -> None:
        runmode = config.get("runmode")
        runmode_value = getattr(runmode, "value", runmode)
        mode = str(runmode_value).lower() if runmode is not None else None
        # Freqtrade normally supplies RunMode. Also support direct construction
        # with an explicit dry-run flag, but never infer permission from a
        # missing/unknown mode.
        if mode is None and config.get("dry_run") is True:
            mode = RunMode.DRY_RUN.value
        if mode == RunMode.DRY_RUN.value:
            if config.get("dry_run") is not True:
                raise OperationalException(
                    "Dry Run mode requires dry_run: true; refusing to start"
                )
        elif mode != RunMode.BACKTEST.value:
            raise OperationalException(
                "TradingAgentsHybridStrategy accepts Backtest and Dry Run only; "
                "live and utility/optimization modes are disabled"
            )
        trading_mode = config.get("trading_mode", "spot")
        trading_mode_value = getattr(trading_mode, "value", trading_mode)
        if str(trading_mode_value).lower() != "spot":
            raise OperationalException(
                "TradingAgentsHybridStrategy supports Spot pairs only; futures are disabled"
            )

    @staticmethod
    def _resolve_signal_path(config: dict[str, Any]) -> Path:
        configured = os.environ.get("NABD_SIGNAL_FILE")
        if configured:
            return Path(configured).expanduser().resolve()
        user_data_dir = config.get("user_data_dir", "user_data")
        return Path(user_data_dir).expanduser() / "tradingagents_signals.json"

    @staticmethod
    def _positive_env(name: str, default: float) -> float:
        raw = os.environ.get(name)
        if raw is None:
            return default
        try:
            value = float(raw)
        except ValueError as exc:
            raise OperationalException(f"{name} must be a positive number") from exc
        if value <= 0 or value != value or value in (float("inf"), float("-inf")):
            raise OperationalException(f"{name} must be a positive finite number")
        return value

    def _confidence_env(self) -> float:
        raw = os.environ.get("NABD_MIN_CONFIDENCE", "0.65")
        try:
            value = float(raw)
        except ValueError as exc:
            raise OperationalException("NABD_MIN_CONFIDENCE must be between 0 and 1") from exc
        if value < 0 or value > 1 or value != value:
            raise OperationalException("NABD_MIN_CONFIDENCE must be between 0 and 1")
        return value

    def _is_dry_run(self) -> bool:
        runmode = self.config.get("runmode")
        runmode_value = getattr(runmode, "value", runmode)
        return (
            str(runmode_value).lower() == RunMode.DRY_RUN.value
            or (runmode is None and self.config.get("dry_run") is True)
        )

    def _refresh_signals(self, *, force: bool = False) -> None:
        try:
            stat = self._signal_path.stat()
        except OSError as exc:
            # Never fall back to an older cached file after a failed refresh.
            self._signals = []
            self._signal_signature = None
            raise OperationalException(
                f"TradingAgents signal file is required: {self._signal_path}. "
                "Run the adapter first or set NABD_SIGNAL_FILE."
            ) from exc
        signature = (stat.st_mtime_ns, stat.st_size)
        if not force and signature == self._signal_signature:
            return
        try:
            # Wall-clock freshness applies only to Dry Run. Backtest uses the
            # candle timestamp, which is essential for historical replay.
            now = datetime.now(timezone.utc) if self._is_dry_run() else None
            signals = load_signal_file(self._signal_path, now=now)
        except SignalError as exc:
            self._signals = []
            self._signal_signature = None
            raise OperationalException(
                f"Invalid TradingAgents signal file {self._signal_path}: {exc}"
            ) from exc
        self._signals = signals
        self._signal_signature = signature

    def bot_start(self, **kwargs: Any) -> None:
        super().bot_start(**kwargs)
        self._applied_signals.clear()
        # Fail before trading if the explicit signal contract is unavailable.
        self._refresh_signals(force=True)

    def _apply_ai_signals(self, dataframe: DataFrame, pair: str) -> DataFrame:
        dataframe = dataframe.copy()
        for column in (
            "ta_signal_id",
            "ta_signal_side",
            "ta_signal_as_of",
            "ta_ai_entry",
            "ta_ai_exit",
        ):
            dataframe.loc[:, column] = "" if column.startswith("ta_signal") else False
        dataframe.loc[:, "ta_signal_confidence"] = 0.0

        live_now = datetime.now(timezone.utc) if self._is_dry_run() else None
        timeframe_minutes = timeframe_to_minutes(self.timeframe)
        for index, candle_open in dataframe["date"].items():
            signal = signal_for_candle(
                self._signals,
                pair,
                candle_open,
                timeframe_minutes,
                live_now=live_now,
                max_age_minutes=self._max_age_minutes,
            )
            if signal is None:
                continue
            applied_key = (pair, signal["signal_id"])
            if applied_key in self._applied_signals:
                continue
            # One research signal can affect only the first eligible candle,
            # including across repeated Freqtrade populate calls.
            self._applied_signals.add(applied_key)
            dataframe.at[index, "ta_signal_id"] = signal["signal_id"]
            dataframe.at[index, "ta_signal_side"] = signal["side"]
            dataframe.at[index, "ta_signal_as_of"] = signal["as_of"]
            dataframe.at[index, "ta_signal_confidence"] = signal["confidence"]

        dataframe.loc[:, "ta_ai_entry"] = (
            (dataframe["ta_signal_side"] == "buy")
            & (dataframe["ta_signal_confidence"] >= self._min_confidence)
        )
        dataframe.loc[:, "ta_ai_exit"] = (
            (dataframe["ta_signal_side"] == "sell")
            & (dataframe["ta_signal_confidence"] >= self._min_confidence)
        )
        return dataframe

    def populate_indicators(self, dataframe: DataFrame, metadata: dict) -> DataFrame:
        self._refresh_signals()
        dataframe = super().populate_indicators(dataframe, metadata)
        return self._apply_ai_signals(dataframe, metadata.get("pair", ""))

    def populate_entry_trend(self, dataframe: DataFrame, metadata: dict) -> DataFrame:
        dataframe = super().populate_entry_trend(dataframe, metadata)
        technical_entry = dataframe["enter_long"].eq(1)
        ai_entry = dataframe["ta_ai_entry"].fillna(False).astype(bool)
        dataframe.loc[:, "enter_long"] = (technical_entry & ai_entry).astype(int)
        dataframe.loc[
            technical_entry & ~ai_entry, "enter_tag"
        ] = "technical_only_blocked_missing_ai"
        dataframe.loc[dataframe["enter_long"].eq(1), "enter_tag"] = (
            "tradingagents+technical"
        )
        return dataframe

    def populate_exit_trend(self, dataframe: DataFrame, metadata: dict) -> DataFrame:
        dataframe = super().populate_exit_trend(dataframe, metadata)
        technical_exit = dataframe["exit_long"].eq(1)
        ai_exit = dataframe["ta_ai_exit"].fillna(False).astype(bool)
        # AI sell is not an autonomous order. It can accelerate an exit only
        # with a bearish technical confirmation; technical/risk exits remain.
        trend_confirmation = (
            (dataframe["macd"] < dataframe["macd_signal"])
            | (dataframe["close"] < dataframe["ema_50"])
        )
        dataframe.loc[:, "exit_long"] = (
            technical_exit | (ai_exit & trend_confirmation)
        ).astype(int)
        dataframe.loc[
            ai_exit & trend_confirmation & ~technical_exit, "exit_tag"
        ] = "tradingagents_sell+technical_confirmation"
        return dataframe
