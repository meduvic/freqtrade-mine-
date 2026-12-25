"""Standard-library tests for the Freqtrade signal-store contract."""

from __future__ import annotations

import json
import sys
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from tradingagents.signal_store import (  # noqa: E402
    SignalError,
    load_signal_file,
    normalize_signal,
    signal_for_candle,
)


def record(**overrides):
    value = {
        "signal_id": "ta-test",
        "type": "nabd_signal",
        "pair": "BTC/USDT",
        "as_of": "2026-12-25T10:00:00.000Z",
        "side": "buy",
        "confidence": 0.8,
        "source": "tradingagents",
        "validation": "nabd-v1",
        "rationale": "test research",
        "sources": ["e1"],
    }
    value.update(overrides)
    return value


def at(value):
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


class SignalStoreTests(unittest.TestCase):
    def test_normalizes_timestamp_and_rejects_unknown_fields(self):
        normalized = normalize_signal(record(as_of="2026-12-25T12:00:00+02:00"))
        self.assertEqual(normalized["as_of"], "2026-12-25T10:00:00.000Z")
        with self.assertRaises(SignalError):
            normalize_signal(record(unexpected="not allowed"))
        with self.assertRaises(SignalError):
            normalize_signal(record(confidence=True))
        with self.assertRaises(SignalError):
            normalize_signal(record(as_of="2026-12-25T10:00:00"))

    def test_file_validation_is_fail_closed_and_deduplicates_identical_records(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "signals.json"
            path.write_text(json.dumps({"schema": "nabd-signals/v1", "signals": [record(), record()]}))
            self.assertEqual(len(load_signal_file(path)), 1)

            path.write_text(json.dumps({
                "schema": "nabd-signals/v1",
                "signals": [record(), record(signal_id="other", side="sell")],
            }))
            with self.assertRaises(SignalError):
                load_signal_file(path)

            path.write_text("not json")
            with self.assertRaises(SignalError):
                load_signal_file(path)

    def test_future_record_is_rejected_for_dry_run_but_historical_load_is_allowed(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "signals.json"
            path.write_text(json.dumps({
                "schema": "nabd-signals/v1",
                "signals": [record(as_of="2026-12-25T10:10:00.000Z")],
            }))
            self.assertEqual(len(load_signal_file(path)), 1)
            with self.assertRaises(SignalError):
                load_signal_file(path, now=at("2026-12-25T10:05:00Z"))

    def test_candle_selection_never_uses_a_future_signal(self):
        signals = [normalize_signal(record(as_of="2026-12-25T10:02:00.000Z"))]
        self.assertIsNone(signal_for_candle(signals, "BTC/USDT", at("2026-12-25T10:00:00Z"), 5))
        selected = signal_for_candle(signals, "BTC/USDT", at("2026-12-25T10:05:00Z"), 5)
        self.assertIsNotNone(selected)
        self.assertEqual(selected["signal_id"], "ta-test")
        self.assertIsNone(signal_for_candle(signals, "BTC/USDT", at("2026-12-25T10:10:00Z"), 5))
        self.assertIsNone(signal_for_candle([{}], "BTC/USDT", at("2026-12-25T10:05:00Z"), 5))
        self.assertIsNone(signal_for_candle(
            [record(confidence=99)], "BTC/USDT", at("2026-12-25T10:05:00Z"), 5
        ))
        self.assertIsNone(signal_for_candle(
            [record(side="live_order")], "BTC/USDT", at("2026-12-25T10:05:00Z"), 5
        ))

    def test_latest_known_signal_wins_and_ambiguity_is_not_actionable(self):
        first = normalize_signal(record(signal_id="first", as_of="2026-12-25T10:00:00Z"))
        second = normalize_signal(record(
            signal_id="second", as_of="2026-12-25T10:03:00Z", side="sell"
        ))
        selected = signal_for_candle(
            [first, second], "BTC/USDT", at("2026-12-25T10:05:00Z"), 5
        )
        self.assertEqual(selected["signal_id"], "second")
        ambiguous = signal_for_candle(
            [first, normalize_signal(record(signal_id="other", side="sell"))],
            "BTC/USDT", at("2026-12-25T10:05:00Z"), 5,
        )
        self.assertIsNone(ambiguous)

    def test_dry_run_wall_clock_freshness_is_separate_from_historical_replay(self):
        signal = normalize_signal(record(as_of="2026-12-25T10:00:00Z"))
        candle = at("2026-12-25T10:20:00Z")
        self.assertIsNotNone(signal_for_candle([signal], "BTC/USDT", candle, 60))
        self.assertIsNone(signal_for_candle(
            [signal], "BTC/USDT", candle, 60,
            live_now=candle, max_age_minutes=10,
        ))


if __name__ == "__main__":
    unittest.main()
