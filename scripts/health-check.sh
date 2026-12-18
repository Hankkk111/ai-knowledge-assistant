#!/usr/bin/env bash
#
# health-check.sh — verifies the AI Knowledge Assistant deployment is healthy.
# Checks: HTTP /health endpoint, systemd service status, disk space.
# Exits non-zero on any failure, so it can gate CI/CD or be run from cron.
#
# Usage:
#   ./health-check.sh                          # checks localhost:3000
#   BASE_URL=http://1.2.3.4:3000 ./health-check.sh
#   ./health-check.sh --remote-service          # also checks systemd (run on the host itself, needs sudo)
#   DISK_THRESHOLD_PERCENT=90 ./health-check.sh --remote-service   # fail at 90% disk usage instead of 85%
#   ./health-check.sh --help                    # prints usage; unknown arguments exit with status 2

set -euo pipefail

BASE_URL="${BASE_URL:-}"
# Trim surrounding whitespace first: a value copied from an .env file or a CI
# secret often ends in a space or newline, which curl would send as part of
# the URL and fail with HTTP 000, and which would also hide a trailing slash
# from the loop below. A value that is only whitespace counts as unset.
BASE_URL="${BASE_URL#"${BASE_URL%%[![:space:]]*}"}"
BASE_URL="${BASE_URL%"${BASE_URL##*[![:space:]]}"}"
BASE_URL="${BASE_URL:-http://localhost:3000}"
# Drop trailing slashes, so BASE_URL=https://host/ requests /health rather
# than //health, which the API answers with a 404.
while [[ "$BASE_URL" == */ ]]; do
  BASE_URL="${BASE_URL%/}"
done
DISK_THRESHOLD_PERCENT="${DISK_THRESHOLD_PERCENT:-85}"
BODY_PREVIEW_BYTES=200
SERVICE_NAME="ai-knowledge-assistant"
CHECK_SERVICE=false

usage() {
  echo "Usage: [BASE_URL=http://host:port] [DISK_THRESHOLD_PERCENT=1-100] $0 [--remote-service]"
}

# Reject unknown arguments: a typo such as "--remote-services" would otherwise
# be ignored, silently skipping the systemd and disk checks while still
# reporting "All checks passed."
for arg in "$@"; do
  case "$arg" in
    --remote-service)
      CHECK_SERVICE=true
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown argument: $arg" >&2
      usage >&2
      exit 2
      ;;
  esac
done

# DISK_THRESHOLD_PERCENT can be overridden, e.g. on a host with a small root
# volume. A value that is not a whole number would break the -ge comparison in
# the disk check: "85%" is a bash syntax error there, which the elif treats as
# false, so the check reported OK whatever the usage, and "abc" aborts the run
# under `set -u`. Reject it up front with a clear message and the same exit
# status as a bad argument. Leading zeros are read as decimal, not octal.
if [[ ! "$DISK_THRESHOLD_PERCENT" =~ ^[0-9]+$ ]] || (( 10#$DISK_THRESHOLD_PERCENT < 1 || 10#$DISK_THRESHOLD_PERCENT > 100 )); then
  echo "DISK_THRESHOLD_PERCENT must be a whole number from 1 to 100 (got: '${DISK_THRESHOLD_PERCENT}')" >&2
  exit 2
fi
DISK_THRESHOLD_PERCENT=$((10#$DISK_THRESHOLD_PERCENT))

FAILED=0

log() {
  echo "[$(date '+%Y-%m-%d %H:%M:%S')] $1"
}

fail() {
  echo "[$(date '+%Y-%m-%d %H:%M:%S')] FAIL: $1" >&2
  FAILED=1
}

# Prints at most BODY_PREVIEW_BYTES of the response body, on one line, with
# "..." when it was cut: a proxy's HTML error page would otherwise flood the
# log.
body_preview() {
  local preview
  preview=$(head -c "$BODY_PREVIEW_BYTES" "$RESPONSE_FILE" | tr '\r\n' '  ')
  if [[ $(wc -c < "$RESPONSE_FILE") -gt "$BODY_PREVIEW_BYTES" ]]; then
    preview="${preview}..."
  fi
  printf '%s' "$preview"
}

# --- 1. HTTP health check ---
# Use a private temp file: a fixed /tmp path collides when two checks run at
# once (e.g. cron overlapping a manual run) and is left behind if the script
# is interrupted.
RESPONSE_FILE=$(mktemp)
trap 'rm -f "$RESPONSE_FILE"' EXIT

log "Checking ${BASE_URL}/health ..."
# Without curl (e.g. a minimal container image) the request below printed
# "command not found" and the check reported "HTTP 000", which reads like the
# API is unreachable. Say what is actually missing instead.
if ! command -v curl >/dev/null 2>&1; then
  HTTP_STATUS=""
else
  # On a connection failure curl already prints "000" for %{http_code} before
  # exiting non-zero, so only fall back to "000" when it printed nothing.
  HTTP_STATUS=$(curl -s -o "$RESPONSE_FILE" -w "%{http_code}" --max-time 10 "${BASE_URL}/health" || true)
  HTTP_STATUS="${HTTP_STATUS:-000}"
fi

if [[ -z "$HTTP_STATUS" ]]; then
  fail "curl not found; install curl to check ${BASE_URL}/health"
elif [[ "$HTTP_STATUS" != "200" ]]; then
  # Quote the body when there is one: the API's or API Gateway's error text
  # (e.g. {"message":"Internal server error"}) says more about the failure
  # than the status code alone.
  if [[ -s "$RESPONSE_FILE" ]]; then
    fail "Health endpoint returned HTTP ${HTTP_STATUS} (expected 200; body: $(body_preview))"
  else
    fail "Health endpoint returned HTTP ${HTTP_STATUS} (expected 200)"
  fi
else
  # Allow whitespace around the colon: a pretty-printed body such as
  # {"status": "ok"} is just as healthy as the compact one this API sends.
  STATUS_FIELD=$(grep -oE '"status"[[:space:]]*:[[:space:]]*"[^"]*"' "$RESPONSE_FILE" | sed -E 's/.*"([^"]*)"$/\1/' || echo "")
  if [[ "$STATUS_FIELD" != "ok" ]]; then
    fail "Health endpoint body did not report status=ok (got: $(body_preview))"
  else
    log "OK: health endpoint responding normally"
  fi
fi

# --- 2. systemd service check (only meaningful when run on the host) ---
if [[ "$CHECK_SERVICE" == "true" ]]; then
  log "Checking systemd service '${SERVICE_NAME}' ..."
  # Run off the host (e.g. on a laptop or in a container), systemctl is
  # missing and the check used to report the service as "not active" with an
  # empty status, plus a "command not found" from bash, which looks like the
  # service is down. Say what is actually wrong instead.
  if ! command -v systemctl >/dev/null 2>&1; then
    fail "systemctl not found; --remote-service must be run on the host where ${SERVICE_NAME} runs under systemd"
  elif systemctl is-active --quiet "$SERVICE_NAME"; then
    log "OK: ${SERVICE_NAME} is active"
  else
    fail "${SERVICE_NAME} is not active (systemctl status: $(systemctl is-active "$SERVICE_NAME" || true))"
  fi
fi

# --- 3. Disk space check (only meaningful when run on the host) ---
if [[ "$CHECK_SERVICE" == "true" ]]; then
  log "Checking disk space on / ..."
  # -P keeps each filesystem on one line: without it, df wraps a long device
  # name (e.g. an LVM or NVMe path) onto its own line, so line 2 holds no
  # usage column and the check compared an empty string against the threshold.
  DISK_USAGE=$(df -P / | awk 'NR==2 {gsub("%","",$5); print $5}')
  if [[ ! "$DISK_USAGE" =~ ^[0-9]+$ ]]; then
    fail "Could not read disk usage for / (got: '${DISK_USAGE}')"
  elif [[ "$DISK_USAGE" -ge "$DISK_THRESHOLD_PERCENT" ]]; then
    fail "Disk usage at ${DISK_USAGE}%, exceeds threshold of ${DISK_THRESHOLD_PERCENT}%"
  else
    log "OK: disk usage at ${DISK_USAGE}%"
  fi
fi

if [[ "$FAILED" -eq 1 ]]; then
  log "One or more checks failed."
  exit 1
fi

log "All checks passed."
exit 0
