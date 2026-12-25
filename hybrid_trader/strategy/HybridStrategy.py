"""HybridStrategy — educational Freqtrade Dry Run prototype.

This strategy combines technical rules with a transparent heuristic score.
The score is NOT a trained AI model. Replace it with a validated model only
after offline testing. Never use this file as a promise of profitability.
"""

from __future__ import annotations

import numpy as np
from pandas import DataFrame

from freqtrade.strategy import IStrategy


class HybridStrategy(IStrategy):
    """Rule + heuristic-score strategy for backtesting and Dry Run only."""

    INTERFACE_VERSION = 3
    timeframe = "5m"
    can_short = False
    startup_candle_count = 200
    process_only_new_candles = True

    minimal_roi = {"60": 0.02, "30": 0.01, "0": 0.04}
    stoploss = -0.03
    trailing_stop = False
    use_exit_signal = True
    exit_profit_only = False
    ignore_roi_if_entry_signal = False

    order_types = {
        "entry": "limit",
        "exit": "limit",
        "stoploss": "market",
        "stoploss_on_exchange": False,
    }
    order_time_in_force = {"entry": "GTC", "exit": "GTC"}

    plot_config = {
        "main_plot": {"ema_50": {"color": "#5b8cff"}},
        "subplots": {
            "RSI": {"rsi": {"color": "#32d6b0"}},
            "MACD": {
                "macd": {"color": "#5b8cff"},
                "macd_signal": {"color": "#ffb86b"},
            },
        },
    }

    @staticmethod
    def _ema(series, span: int):
        return series.ewm(span=span, adjust=False).mean()

    @staticmethod
    def _rsi(series, period: int = 14):
        delta = series.diff()
        gain = delta.clip(lower=0)
        loss = -delta.clip(upper=0)
        average_gain = gain.ewm(alpha=1 / period, adjust=False, min_periods=period).mean()
        average_loss = loss.ewm(alpha=1 / period, adjust=False, min_periods=period).mean()
        relative_strength = average_gain / average_loss.replace(0, np.nan)
        result = 100 - (100 / (1 + relative_strength))
        # Flat markets and the warmup period should not create artificial signals.
        return result.fillna(50).clip(0, 100)

    def populate_indicators(self, dataframe: DataFrame, metadata: dict) -> DataFrame:
        dataframe = dataframe.copy()
        close = dataframe["close"]
        dataframe["ema_50"] = self._ema(close, 50)
        dataframe["ema_200"] = self._ema(close, 200)
        dataframe["rsi"] = self._rsi(close)

        ema_fast = self._ema(close, 12)
        ema_slow = self._ema(close, 26)
        dataframe["macd"] = ema_fast - ema_slow
        dataframe["macd_signal"] = dataframe["macd"].ewm(span=9, adjust=False).mean()

        # All features use closed candles only; no future data is used.
        dataframe["return_10"] = close.pct_change(10).fillna(0)
        dataframe["volatility_20"] = close.pct_change().rolling(20).std().fillna(0)
        # Transparent heuristic score, intentionally not represented as trained AI.
        dataframe["model_score"] = (
            0.5
            + dataframe["return_10"] * 9
            + (50 - dataframe["rsi"]) * 0.008
            - dataframe["volatility_20"] * 8
        ).clip(0, 1)
        return dataframe

    def populate_entry_trend(self, dataframe: DataFrame, metadata: dict) -> DataFrame:
        dataframe.loc[:, "enter_long"] = 0
        dataframe.loc[:, "enter_tag"] = ""

        rule_score = (
            (dataframe["rsi"] < 40).astype(int) * 0.35
            + (dataframe["macd"] > dataframe["macd_signal"]).astype(int) * 0.35
            + (dataframe["close"] > dataframe["ema_50"]).astype(int) * 0.30
        )
        dataframe["hybrid_score"] = (rule_score * 0.70 + dataframe["model_score"] * 0.30).clip(0, 1)
        entry = (
            (dataframe["hybrid_score"] >= 0.62)
            & (dataframe["rsi"] < 48)
            & (dataframe["macd"] >= dataframe["macd_signal"])
            & (dataframe["close"] > dataframe["ema_50"])
            & (dataframe["volume"] > 0)
        )
        dataframe.loc[entry, "enter_long"] = 1
        dataframe.loc[entry, "enter_tag"] = "hybrid_rule+heuristic"
        return dataframe

    def populate_exit_trend(self, dataframe: DataFrame, metadata: dict) -> DataFrame:
        dataframe.loc[:, "exit_long"] = 0
        dataframe.loc[:, "exit_tag"] = ""
        exit_signal = (
            (
                (dataframe["rsi"] > 65)
                | ((dataframe["macd"] < dataframe["macd_signal"]) & (dataframe["close"] < dataframe["ema_50"]))
            )
            & (dataframe["volume"] > 0)
        )
        dataframe.loc[exit_signal, "exit_long"] = 1
        dataframe.loc[exit_signal, "exit_tag"] = "hybrid_exit"
        return dataframe
