"""Validated, point-in-time storage for TradingAgents research signals.

This module deliberately contains no exchange client and no order-routing code.
It is safe to copy next to a Freqtrade strategy, but the strategy remains the
only component that turns signals into Freqtrade entry/exit columns.
"""

from __future__ import annotations

import json
import math
import re
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Iterable

SCHEMA = "nabd-signals/v1"
SIGNAL_TYPE = "nabd_signal"
SOURCE = "tradingagents"
VALIDATION = "nabd-v1"
MAX_FILE_BYTES = 4 * 1024 * 1024
MAX_SIGNALS = 10_000
PAIR_RE = re.compile(r"^[A-Z0-9]{2,20}/[A-Z0-9]{2,20}$")
ID_RE = re.compile(r"^[A-Za-z0-9_.:-]{1,120}$")
TIMEZONE_RE = re.compile(r"(?:Z|[+-]\d{2}:?\d{2})$", re.IGNORECASE)
ALLOWED_FIELDS = {
    "signal_id",
    "type",
    "pair",
    "as_of",
    "side",
    "confidence",
    "source",
    "validation",
    "rationale",
    "sources",
}


class SignalError(ValueError):
    """A signal file or record failed the explicit nabd-v1 contract."""


def _is_object(value: Any) -> bool:
    return isinstance(value, dict)


def parse_timestamp(value: Any, field: str = "as_of") -> datetime:
    """Parse an ISO timestamp and require an explicit timezone."""
    if not isinstance(value, str) or "T" not in value or not TIMEZONE_RE.search(value):
        raise SignalError(f"{field} must be an ISO timestamp with Z or a numeric timezone")
    try:
        parsed = datetime.fromisoformat(value[:-1] + "+00:00" if value.endswith(("Z", "z")) else value)
    except (TypeError, ValueError) as exc:
        raise SignalError(f"{field} is not a valid timestamp") from exc
    if parsed.tzinfo is None or parsed.utcoffset() is None:
        raise SignalError(f"{field} must include a timezone")
    return parsed.astimezone(timezone.utc)


def canonical_timestamp(value: datetime) -> str:
    """Use the same millisecond UTC representation as the JavaScript adapter."""
    return value.astimezone(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def as_utc_datetime(value: Any) -> datetime:
    """Convert a datetime/pandas-like value without importing pandas."""
    if hasattr(value, "to_pydatetime"):
        value = value.to_pydatetime()
    if isinstance(value, str):
        return parse_timestamp(value, "candle date")
    if not isinstance(value, datetime):
        raise SignalError("Candle date must be a datetime")
    if value.tzinfo is None or value.utcoffset() is None:
        # Freqtrade OHLCV dates are UTC. Treat a naive value as UTC explicitly.
        value = value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc)


def normalize_signal(record: Any) -> dict[str, Any]:
    """Validate and canonicalize one persisted nabd_signal record."""
    if not _is_object(record):
        raise SignalError("Each signal must be a JSON object")
    unknown = set(record) - ALLOWED_FIELDS
    if unknown:
        raise SignalError(f"Unknown signal fields: {', '.join(sorted(unknown))}")

    required = {
        "signal_id", "type", "pair", "as_of", "side", "confidence",
        "source", "validation", "sources",
    }
    missing = required - set(record)
    if missing:
        raise SignalError(f"Missing signal fields: {', '.join(sorted(missing))}")

    pair = record["pair"]
    if not isinstance(pair, str) or not PAIR_RE.fullmatch(pair):
        raise SignalError("pair must use Spot format such as BTC/USDT")
    if record["type"] != SIGNAL_TYPE or record["source"] != SOURCE:
        raise SignalError("Only explicit TradingAgents nabd_signal records are accepted")
    if record["validation"] != VALIDATION:
        raise SignalError(f"validation must be {VALIDATION}")

    signal_id = record["signal_id"]
    if not isinstance(signal_id, str) or not ID_RE.fullmatch(signal_id):
        raise SignalError("signal_id is invalid")
    side = record["side"]
    if side not in {"buy", "sell", "hold"}:
        raise SignalError("side must be buy, sell, or hold")
    confidence = record["confidence"]
    if isinstance(confidence, bool) or not isinstance(confidence, (int, float)):
        raise SignalError("confidence must be a number between 0 and 1")
    if not math.isfinite(confidence) or not 0 <= confidence <= 1:
        raise SignalError("confidence must be a number between 0 and 1")

    rationale = record.get("rationale", "")
    if not isinstance(rationale, str) or len(rationale) > 2_000:
        raise SignalError("rationale must be a string of at most 2000 characters")
    sources = record["sources"]
    if not isinstance(sources, list) or len(sources) > 50:
        raise SignalError("sources must be an array of at most 50 strings")
    if any(not isinstance(source, str) or len(source) > 500 for source in sources):
        raise SignalError("sources must contain only strings of at most 500 characters")

    as_of = parse_timestamp(record["as_of"])
    return {
        "signal_id": signal_id,
        "type": SIGNAL_TYPE,
        "pair": pair,
        "as_of": canonical_timestamp(as_of),
        "side": side,
        "confidence": float(confidence),
        "source": SOURCE,
        "validation": VALIDATION,
        "rationale": rationale,
        "sources": list(sources),
    }


def _check_duplicates(signals: Iterable[dict[str, Any]]) -> list[dict[str, Any]]:
    by_id: dict[str, dict[str, Any]] = {}
    by_time: dict[tuple[str, str], dict[str, Any]] = {}
    for signal in signals:
        previous = by_id.get(signal["signal_id"])
        if previous is not None and previous != signal:
            raise SignalError(f"Conflicting signal_id: {signal['signal_id']}")
        by_id[signal["signal_id"]] = signal
        key = (signal["pair"], signal["as_of"])
        previous_at_time = by_time.get(key)
        if previous_at_time is not None and previous_at_time != signal:
            raise SignalError(f"Conflicting signals at {signal['pair']} {signal['as_of']}")
        by_time[key] = signal
    return sorted(
        by_id.values(), key=lambda signal: (signal["as_of"], signal["signal_id"])
    )


def load_signal_file(
    path: str | Path, *, now: datetime | None = None
) -> list[dict[str, Any]]:
    """Load a bounded JSON file; invalid input fails closed.

    When ``now`` is supplied (Dry Run), future records are rejected. Age is
    checked later against each candle/evaluation time so historical records can
    remain in the same file for Backtest without becoming live signals.
    """
    signal_path = Path(path)
    try:
        size = signal_path.stat().st_size
    except OSError as exc:
        raise SignalError(f"Cannot read signal file {signal_path}: {exc}") from exc
    if size > MAX_FILE_BYTES:
        raise SignalError("Signal file is too large")
    try:
        raw = signal_path.read_bytes()
        if len(raw) > MAX_FILE_BYTES:
            raise SignalError("Signal file is too large")
        payload = json.loads(raw)
    except SignalError:
        raise
    except (OSError, UnicodeError, json.JSONDecodeError) as exc:
        raise SignalError(f"Invalid signal file JSON: {exc}") from exc
    if not _is_object(payload) or payload.get("schema") != SCHEMA:
        raise SignalError(f"Signal file schema must be {SCHEMA}")
    records = payload.get("signals")
    if not isinstance(records, list) or len(records) > MAX_SIGNALS:
        raise SignalError("signals must be an array of at most 10000 records")

    signals = [normalize_signal(record) for record in records]
    signals = _check_duplicates(signals)
    if now is not None:
        evaluation_time = as_utc_datetime(now)
        for signal in signals:
            as_of = parse_timestamp(signal["as_of"])
            if as_of > evaluation_time + timedelta(seconds=60):
                raise SignalError(f"Signal {signal['signal_id']} is in the future")
    return signals


def signal_for_candle(
    signals: Iterable[dict[str, Any]],
    pair: str,
    candle_open: Any,
    timeframe_minutes: int,
    *,
    live_now: datetime | None = None,
    max_age_minutes: float = 30,
) -> dict[str, Any] | None:
    """Return the latest signal known at a candle open, never a future one.

    A signal is eligible only when ``as_of <= candle_open`` and the candle is
    within one timeframe of that timestamp. In Dry Run, wall-clock freshness is
    also enforced. The strategy applies a returned signal only once per signal
    ID, preventing a signal from becoming repeated entries on later candles.
    """
    if not isinstance(timeframe_minutes, int) or timeframe_minutes <= 0:
        raise SignalError("timeframe_minutes must be a positive integer")
    if not math.isfinite(max_age_minutes) or max_age_minutes <= 0:
        raise SignalError("max_age_minutes must be positive")
    candle = as_utc_datetime(candle_open)
    evaluation_time = as_utc_datetime(live_now) if live_now is not None else None
    window = timedelta(minutes=timeframe_minutes)
    candidates: list[tuple[datetime, dict[str, Any]]] = []
    for raw_signal in signals:
        if not isinstance(raw_signal, dict):
            continue
        try:
            # Revalidate direct callers too; never trust an unnormalized record.
            signal = normalize_signal(raw_signal)
            as_of = parse_timestamp(signal["as_of"])
        except (KeyError, SignalError, TypeError, ValueError, AttributeError):
            # Normally load_signal_file has already validated every record.
            # Do not let a caller-supplied malformed record become actionable.
            continue
        if signal.get("pair") != pair:
            continue
        if as_of > candle or candle - as_of > window:
            continue
        if evaluation_time is not None:
            if as_of > evaluation_time + timedelta(seconds=60):
                continue
            if evaluation_time - as_of > timedelta(minutes=max_age_minutes):
                continue
        candidates.append((as_of, signal))
    if not candidates:
        return None
    candidates.sort(key=lambda item: (item[0], item[1]["signal_id"]))
    latest_time = candidates[-1][0]
    latest = [signal for as_of, signal in candidates if as_of == latest_time]
    # load_signal_file rejects this situation. Keep the guard here for direct
    # callers as well: ambiguity means no signal, never an arbitrary choice.
    if len(latest) != 1 or any(signal != latest[0] for signal in latest[1:]):
        return None
    return latest[0]
