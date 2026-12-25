#!/usr/bin/env bash
# Safe orchestration for historical download, backtesting, and Freqtrade Dry Run.
# This script never intentionally switches a configuration to live trading.
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd -- "${SCRIPT_DIR}/../.." && pwd)"
cd "${REPO_ROOT}"

CONFIG="${FREQTRADE_CONFIG:-user_data/config.json}"
STRATEGY="${FREQTRADE_STRATEGY:-HybridStrategy}"
STRATEGY_FILE="${FREQTRADE_STRATEGY_FILE:-user_data/strategies/${STRATEGY}.py}"
EXCHANGE="${FREQTRADE_EXCHANGE:-binance}"
TIMEFRAME="${FREQTRADE_TIMEFRAME:-5m}"
DAYS="${FREQTRADE_DAYS:-90}"
PAIRS_STRING="${FREQTRADE_PAIRS:-BTC/USDT ETH/USDT}"
RUNTIME="${FREQTRADE_RUNTIME:-auto}"
FREQTRADE_BIN="${FREQTRADE_BIN:-freqtrade}"
TEMP_DIR=""

cleanup() {
  if [[ -n "${TEMP_DIR:-}" ]]; then
    rm -rf -- "${TEMP_DIR}"
  fi
}
trap cleanup EXIT

log() {
  printf '\n==> %s\n' "$*"
}

die() {
  printf 'ERROR: %s\n' "$*" >&2
  exit 1
}

usage() {
  cat <<'EOF'
Usage:
  ./hybrid_trader/scripts/run_hybrid.sh download
  ./hybrid_trader/scripts/run_hybrid.sh backtest
  ./hybrid_trader/scripts/run_hybrid.sh dry-run [--yes]
  ./hybrid_trader/scripts/run_hybrid.sh all [--yes]

Stages:
  download   Download real Binance OHLCV history (public data; no trading).
  backtest   Run Freqtrade Backtesting using user_data/config.json.
  dry-run    Start Freqtrade trade with enforced --dry-run.
  all        Download -> Backtest -> confirmation -> Dry Run.

Environment overrides:
  FREQTRADE_CONFIG, FREQTRADE_STRATEGY, FREQTRADE_STRATEGY_FILE,
  FREQTRADE_EXCHANGE, FREQTRADE_TIMEFRAME, FREQTRADE_DAYS,
  FREQTRADE_PAIRS, FREQTRADE_RUNTIME (auto|docker|native),
  FREQTRADE_BIN (native executable path).

Safety:
  Backtest and Dry Run require valid JSON with "dry_run": true.
  The trade command always receives Freqtrade's --dry-run flag.
  Docker Dry Run uses a temporary Compose override and a separate SQLite DB.
EOF
}

command_exists() {
  command -v "$1" >/dev/null 2>&1
}

require_python() {
  command_exists python3 || die "python3 is required for the dry-run config guard"
}

validate_config() {
  require_python
  [[ -f "${CONFIG}" ]] || die "Config not found: ${CONFIG}"
  if ! python3 - "${CONFIG}" <<'PY'
import json
import sys
from pathlib import Path

path = Path(sys.argv[1])
try:
    config = json.loads(path.read_text(encoding="utf-8"))
except (OSError, json.JSONDecodeError) as exc:
    print(f"Invalid config JSON: {exc}", file=sys.stderr)
    raise SystemExit(1)

if config.get("dry_run") is not True:
    print('Refusing to continue: config must contain "dry_run": true', file=sys.stderr)
    raise SystemExit(1)
PY
  then
    die "Refusing to continue because the config failed the Dry Run guard"
  fi
  log "Dry Run guard passed for ${CONFIG}"
}

validate_strategy() {
  [[ "${STRATEGY}" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || die "Invalid strategy name"
  [[ -f "${STRATEGY_FILE}" ]] || die "Strategy file not found: ${STRATEGY_FILE}"
}

detect_runtime() {
  if [[ "${RUNTIME}" != "auto" ]]; then
    [[ "${RUNTIME}" == "docker" || "${RUNTIME}" == "native" ]] || die "Invalid FREQTRADE_RUNTIME"
    return
  fi

  if command_exists docker && docker compose version >/dev/null 2>&1; then
    RUNTIME=docker
  elif command_exists "${FREQTRADE_BIN}"; then
    RUNTIME=native
  else
    die "No Freqtrade runtime found. Install Docker Compose or put freqtrade on PATH"
  fi
  log "Detected runtime: ${RUNTIME}"
}

run_freqtrade() {
  case "${RUNTIME}" in
    docker)
      docker compose run --rm freqtrade "$@"
      ;;
    native)
      "${FREQTRADE_BIN}" "$@"
      ;;
    *)
      die "Runtime has not been initialized"
      ;;
  esac
}

download_data() {
  log "Downloading real ${EXCHANGE} historical candles"
  # Public OHLCV download only; this command never submits an order. Pass the
  # selected local config so datadir and dataformat match Backtest/Dry Run.
  run_freqtrade download-data \
    --config "${CONFIG}" \
    --exchange "${EXCHANGE}" \
    --pairs "${PAIRS[@]}" \
    --timeframes "${TIMEFRAME}" \
    --days "${DAYS}"
}

backtest() {
  validate_config
  validate_strategy
  log "Running Freqtrade Backtesting"
  run_freqtrade backtesting \
    --config "${CONFIG}" \
    --strategy "${STRATEGY}" \
    --timeframe "${TIMEFRAME}"
}

start_docker_dry_run() {
  [[ -f docker-compose.yml ]] || die "docker-compose.yml not found in repository root"
  [[ "${CONFIG}" == user_data/* || "${CONFIG}" == ./user_data/* ]] || \
    die "Docker Dry Run requires a config inside user_data; use native mode for other paths"
  [[ "${STRATEGY_FILE}" == user_data/strategies/* || "${STRATEGY_FILE}" == ./user_data/strategies/* ]] || \
    die "Docker Dry Run requires the strategy inside user_data/strategies"

  local config_relative="${CONFIG#./}"
  [[ "${config_relative}" =~ ^[A-Za-z0-9_./-]+$ ]] || die "Unsupported config path for Docker"
  local container_config="/freqtrade/${config_relative}"
  TEMP_DIR="$(mktemp -d)"

  cat > "${TEMP_DIR}/hybrid.yml" <<EOF
services:
  freqtrade:
    command: >
      trade
      --logfile /freqtrade/user_data/logs/hybrid.log
      --db-url sqlite:////freqtrade/user_data/hybrid_tradesv3.sqlite
      --config ${container_config}
      --strategy ${STRATEGY}
      --dry-run
EOF

  log "Starting Docker Freqtrade with enforced --dry-run"
  docker compose -f docker-compose.yml -f "${TEMP_DIR}/hybrid.yml" up -d
}

start_dry_run() {
  validate_config
  validate_strategy
  if [[ "${RUNTIME}" == "native" ]]; then
    log "Starting native Freqtrade with enforced --dry-run"
    "${FREQTRADE_BIN}" trade \
      --config "${CONFIG}" \
      --strategy "${STRATEGY}" \
      --dry-run
  else
    start_docker_dry_run
  fi
}

confirm_dry_run() {
  [[ "${ASSUME_YES}" == "1" ]] && return
  if [[ ! -t 0 ]]; then
    die "Non-interactive Dry Run requires --yes after reviewing the config"
  fi
  local answer
  read -r -p "Start Freqtrade Dry Run with real market prices and simulated orders? [y/N] " answer
  if [[ "${answer}" != "y" && "${answer}" != "Y" && \
        "${answer}" != "yes" && "${answer}" != "YES" && \
        "${answer}" != "نعم" ]]; then
    die "Cancelled before Dry Run"
  fi
}

ASSUME_YES=0
if [[ $# -gt 0 ]]; then
  STAGE="$1"
  shift
else
  STAGE=all
fi
if [[ "${STAGE}" == "--yes" ]]; then
  STAGE=all
  ASSUME_YES=1
fi
if [[ $# -gt 0 ]]; then
  if [[ "${1}" == "--yes" && $# -eq 1 ]]; then
    ASSUME_YES=1
    shift
  else
    usage >&2
    exit 2
  fi
fi

if [[ "${STAGE}" == "-h" || "${STAGE}" == "--help" ]]; then
  usage
  exit 0
fi

read -r -a PAIRS <<< "${PAIRS_STRING}"
[[ ${#PAIRS[@]} -gt 0 ]] || die "FREQTRADE_PAIRS cannot be empty"

detect_runtime

case "${STAGE}" in
  download)
    download_data
    ;;
  backtest)
    backtest
    ;;
  dry-run)
    confirm_dry_run
    start_dry_run
    ;;
  all)
    # Fail before downloading if the eventual backtest/dry-run config is unsafe.
    validate_config
    validate_strategy
    download_data
    backtest
    confirm_dry_run
    start_dry_run
    ;;
  *)
    usage >&2
    exit 2
    ;;
esac
