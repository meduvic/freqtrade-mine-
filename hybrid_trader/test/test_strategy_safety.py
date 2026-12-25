"""Dependency-free safety-guard tests for the Freqtrade strategy wrapper."""

from __future__ import annotations

import importlib.util
import sys
import types
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]


def load_strategy_module():
    store_spec = importlib.util.spec_from_file_location(
        "tradingagents_signal_store", ROOT / "tradingagents" / "signal_store.py"
    )
    store = importlib.util.module_from_spec(store_spec)
    store_spec.loader.exec_module(store)

    pandas = types.ModuleType("pandas")
    pandas.DataFrame = object
    freqtrade = types.ModuleType("freqtrade")
    freqtrade.__path__ = []
    enums = types.ModuleType("freqtrade.enums")
    enums.RunMode = types.SimpleNamespace(
        LIVE=types.SimpleNamespace(value="live"),
        DRY_RUN=types.SimpleNamespace(value="dry_run"),
        BACKTEST=types.SimpleNamespace(value="backtest"),
    )
    exceptions = types.ModuleType("freqtrade.exceptions")

    class OperationalException(Exception):
        pass

    exceptions.OperationalException = OperationalException
    exchange = types.ModuleType("freqtrade.exchange")
    exchange.timeframe_to_minutes = lambda timeframe: 5
    hybrid = types.ModuleType("HybridStrategy")

    class HybridStrategy:
        timeframe = "5m"

        def __init__(self, config):
            self.config = config

        def bot_start(self, **kwargs):
            pass

    hybrid.HybridStrategy = HybridStrategy
    modules = {
        "pandas": pandas,
        "freqtrade": freqtrade,
        "freqtrade.enums": enums,
        "freqtrade.exceptions": exceptions,
        "freqtrade.exchange": exchange,
        "HybridStrategy": hybrid,
        "tradingagents_signal_store": store,
    }
    with patch.dict(sys.modules, modules):
        spec = importlib.util.spec_from_file_location(
            "TradingAgentsHybridStrategy_under_test",
            ROOT / "strategy" / "TradingAgentsHybridStrategy.py",
        )
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
    return module, OperationalException


class StrategySafetyTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.module, cls.operational_error = load_strategy_module()
        cls.strategy_class = cls.module.TradingAgentsHybridStrategy

    def test_live_mode_is_rejected_even_if_dry_run_flag_is_true(self):
        with self.assertRaises(self.operational_error):
            self.strategy_class._assert_safe_runmode({"runmode": "live", "dry_run": True})

    def test_dry_run_requires_literal_true(self):
        for value in (None, False, 0, "true"):
            config = {"runmode": "dry_run"}
            if value is not None:
                config["dry_run"] = value
            with self.subTest(value=value), self.assertRaises(self.operational_error):
                self.strategy_class._assert_safe_runmode(config)
        self.strategy_class._assert_safe_runmode({"runmode": "dry_run", "dry_run": True})

    def test_other_run_modes_are_rejected(self):
        for mode in ("hyperopt", "plot", "webserver", "other", None):
            with self.subTest(mode=mode), self.assertRaises(self.operational_error):
                self.strategy_class._assert_safe_runmode({"runmode": mode, "dry_run": False})

    def test_futures_are_rejected_in_backtest_and_dry_run(self):
        for runmode, dry_run in (("backtest", False), ("dry_run", True)):
            with self.subTest(runmode=runmode), self.assertRaises(self.operational_error):
                self.strategy_class._assert_safe_runmode({
                    "runmode": runmode, "dry_run": dry_run, "trading_mode": "futures",
                })

    def test_backtest_is_allowed_without_live_execution(self):
        self.strategy_class._assert_safe_runmode({"runmode": "backtest", "dry_run": False})


if __name__ == "__main__":
    unittest.main()
