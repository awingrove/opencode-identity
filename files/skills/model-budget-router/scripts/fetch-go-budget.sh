#!/usr/bin/env bash
# fetch-go-budget.sh — snapshot OpenCode Go quota, billing-cycle pace, and the
# live model lineup into one normalized file (~/.config/opencode/go-budget.json)
# for the budget-router tool.
#
# Data sources, in order of preference:
#   1. Live quota  : GET https://opencode.ai/inference/go/v1/usage   (needs a Go key)
#   2. Cached      : percentages preserved from the previous snapshot
#   3. Manual      : --5h / --weekly / --monthly CLI overrides
#
# Also fetches:
#   - The live Go model lineup (GET /inference/go/v1/models), including each
#     model's `go.monthly_usage` cap and `go.training` flag.
#   - A 30-day usage CSV (GET /console/api/v2/usage/export?range=30d) when the
#     key has Usage › Read. Failure is non-fatal.
#
# Environment:
#   OPENCODE_API_KEY       personal or service-account key (Models › Read)
#   OPENCODE_GO_API_KEY    overrides the key used for the quota endpoint
#   OPENCODE_CONSOLE_KEY   overrides the key used for the usage CSV
#                          (needs Usage › Read; owner/admin personal key or
#                          service-account key)
#   OPENCODE_BILLING_DAY   day of month your Go cycle resets (default 1)
#   OPENCODE_BUDGET_FILE   output path (default ~/.config/opencode/go-budget.json)
#   OPENCODE_USAGE_CSV     CSV output path (default ~/.config/opencode/usage-30d.csv)
set -euo pipefail

command -v curl >/dev/null 2>&1 || { echo "Error: curl is required" >&2; exit 1; }
command -v jq   >/dev/null 2>&1 || { echo "Error: jq is required" >&2; exit 1; }

OUT_FILE="${OPENCODE_BUDGET_FILE:-$HOME/.config/opencode/go-budget.json}"
CSV_FILE="${OPENCODE_USAGE_CSV:-$HOME/.config/opencode/usage-30d.csv}"
BILLING_DAY="${OPENCODE_BILLING_DAY:-1}"

API_KEY="${OPENCODE_API_KEY:-}"
GO_KEY="${OPENCODE_GO_API_KEY:-$API_KEY}"
CONSOLE_KEY="${OPENCODE_CONSOLE_KEY:-$API_KEY}"

MANUAL_5H=""
MANUAL_WEEKLY=""
MANUAL_MONTHLY=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --5h|--weekly|--monthly|--billing-day)
      [[ $# -ge 2 ]] || { echo "Error: $1 requires a value (a plain number)" >&2; exit 1; }
      case "$1" in
        --5h)          MANUAL_5H="$2" ;;
        --weekly)      MANUAL_WEEKLY="$2" ;;
        --monthly)     MANUAL_MONTHLY="$2" ;;
        --billing-day) BILLING_DAY="$2" ;;
      esac
      shift 2 ;;
    *) echo "Unknown arg: $1" >&2; exit 1 ;;
  esac
done

mkdir -p "$(dirname "$OUT_FILE")"

# 1. Billing cycle elapsed % (portable: no GNU date -d, works on macOS)
TODAY_DAY=$(date +%-d)
YEAR=$(date +%Y)
MONTH=$(date +%m)
case "$MONTH" in
  01|03|05|07|08|10|12) DAYS_IN_MONTH=31 ;;
  04|06|09|11)          DAYS_IN_MONTH=30 ;;
  02)
    if (( (YEAR % 4 == 0 && YEAR % 100 != 0) || YEAR % 400 == 0 )); then
      DAYS_IN_MONTH=29
    else
      DAYS_IN_MONTH=28
    fi
    ;;
esac
if (( TODAY_DAY >= BILLING_DAY )); then
  ELAPSED_DAYS=$(( TODAY_DAY - BILLING_DAY + 1 ))
else
  ELAPSED_DAYS=$(( DAYS_IN_MONTH - BILLING_DAY + TODAY_DAY + 1 ))
fi
CYCLE_ELAPSED_PCT=$(awk -v e="$ELAPSED_DAYS" -v d="$DAYS_IN_MONTH" 'BEGIN { printf "%.1f", (e / d) * 100 }')

# 2. Fetch live Go model lineup (preserve the previous lineup on failure)
MODELS_JSON="[]"
MODELS_SOURCE="no_key"
PREV_MODELS="[]"
if [[ -f "$OUT_FILE" ]]; then
  PREV_MODELS=$(jq -c 'if (.models | type) == "array" then .models else [] end' "$OUT_FILE" 2>/dev/null || echo "[]")
fi
if [[ -n "$API_KEY" ]]; then
  RAW_MODELS=$(curl -fsS "https://opencode.ai/inference/go/v1/models" \
    -H "Authorization: Bearer $API_KEY" 2>/dev/null || true)
  if [[ -n "$RAW_MODELS" ]] && jq -e '(.data // .models // .) | type == "array"' >/dev/null 2>&1 <<<"$RAW_MODELS"; then
    MODELS_JSON=$(jq '(.data // .models // .)' <<<"$RAW_MODELS")
    MODELS_SOURCE="live"
  else
    MODELS_JSON="$PREV_MODELS"
    if [[ "$PREV_MODELS" != "[]" ]]; then
      MODELS_SOURCE="preserved_after_failure"
      echo "Warning: Go lineup fetch failed (key may lack Models > Read) — keeping the previously fetched lineup" >&2
    else
      MODELS_SOURCE="fetch_failed"
      echo "Warning: Go lineup fetch failed (key may lack Models > Read) — models list stays empty" >&2
    fi
  fi
fi

# 3. Fetch live Go quota (documented endpoint; meters are rolling/weekly/monthly)
QUOTA_SOURCE="no_key"
QUOTA_5H="null"
QUOTA_WEEKLY="null"
QUOTA_MONTHLY="null"
RAW_QUOTA_JSON="null"

if [[ -n "$GO_KEY" ]]; then
  RAW_QUOTA=$(curl -fsS "https://opencode.ai/inference/go/v1/usage" \
    -H "Authorization: Bearer $GO_KEY" 2>/dev/null || true)
  if [[ -n "$RAW_QUOTA" ]] && jq -e '.usage' >/dev/null 2>&1 <<<"$RAW_QUOTA"; then
    RAW_QUOTA_JSON="$RAW_QUOTA"
    QUOTA_SOURCE="go_usage_endpoint"
    QUOTA_5H=$(jq -r '.usage.rolling.percent // empty' <<<"$RAW_QUOTA" || true)
    QUOTA_WEEKLY=$(jq -r '.usage.weekly.percent // empty' <<<"$RAW_QUOTA" || true)
    QUOTA_MONTHLY=$(jq -r '.usage.monthly.percent // empty' <<<"$RAW_QUOTA" || true)
    [[ -z "$QUOTA_5H" ]] && QUOTA_5H="null"
    [[ -z "$QUOTA_WEEKLY" ]] && QUOTA_WEEKLY="null"
    [[ -z "$QUOTA_MONTHLY" ]] && QUOTA_MONTHLY="null"
  else
    QUOTA_SOURCE="quota_fetch_failed"
    echo "Warning: quota endpoint fetch failed (the key may not read /inference/go/v1/usage — use the Go subscriber's personal key or a service-account key). Seed real percentages with --5h/--weekly/--monthly; routing stays fail-closed (posture UNKNOWN) until then." >&2
  fi
fi

# 4. Fetch 30-day usage CSV (Console API; key needs Usage › Read)
CSV_FETCHED="false"
if [[ -n "$CONSOLE_KEY" ]]; then
  if curl -fsS "https://opencode.ai/console/api/v2/usage/export?range=30d" \
    -H "Authorization: Bearer $CONSOLE_KEY" \
    -o "$CSV_FILE" 2>/dev/null; then
    CSV_FETCHED="true"
  fi
fi

# 5. Preserve cached percentages if live fetch returned null, then apply CLI overrides
PREV_5H="null"; PREV_WEEKLY="null"; PREV_MONTHLY="null"
if [[ -f "$OUT_FILE" ]]; then
  PREV_5H=$(jq -r '.quota_used_pct.five_hour // "null"' "$OUT_FILE")
  PREV_WEEKLY=$(jq -r '.quota_used_pct.weekly // "null"' "$OUT_FILE")
  PREV_MONTHLY=$(jq -r '.quota_used_pct.monthly // "null"' "$OUT_FILE")
fi

[[ "$QUOTA_5H" == "null" ]] && QUOTA_5H="$PREV_5H"
[[ "$QUOTA_WEEKLY" == "null" ]] && QUOTA_WEEKLY="$PREV_WEEKLY"
[[ "$QUOTA_MONTHLY" == "null" ]] && QUOTA_MONTHLY="$PREV_MONTHLY"

if [[ -n "$MANUAL_5H" ]];      then QUOTA_5H="$MANUAL_5H";           QUOTA_SOURCE="manual_override"; fi
if [[ -n "$MANUAL_WEEKLY" ]];  then QUOTA_WEEKLY="$MANUAL_WEEKLY";   QUOTA_SOURCE="manual_override"; fi
if [[ -n "$MANUAL_MONTHLY" ]]; then QUOTA_MONTHLY="$MANUAL_MONTHLY"; QUOTA_SOURCE="manual_override"; fi

# 6. Write normalized snapshot
jq -n \
  --arg updated_at "$(date -u +"%Y-%m-%dT%H:%M:%SZ")" \
  --arg quota_source "$QUOTA_SOURCE" \
  --arg models_source "$MODELS_SOURCE" \
  --argjson cycle_elapsed_pct "$CYCLE_ELAPSED_PCT" \
  --argjson billing_day "$BILLING_DAY" \
  --argjson q5h "$QUOTA_5H" \
  --argjson qweek "$QUOTA_WEEKLY" \
  --argjson qmonth "$QUOTA_MONTHLY" \
  --argjson csv_fetched "$CSV_FETCHED" \
  --arg csv_path "$CSV_FILE" \
  --argjson models "$MODELS_JSON" \
  --argjson raw_quota "$RAW_QUOTA_JSON" \
  '{
    updated_at: $updated_at,
    quota_source: $quota_source,
    models_source: $models_source,
    billing_day: $billing_day,
    cycle_elapsed_pct: $cycle_elapsed_pct,
    quota_used_pct: {
      five_hour: $q5h,
      weekly: $qweek,
      monthly: $qmonth
    },
    usage_csv: {
      fetched: $csv_fetched,
      path: $csv_path
    },
    models: $models,
    raw_quota: $raw_quota
  }' > "$OUT_FILE"

echo "Updated $OUT_FILE (quota: $QUOTA_SOURCE, models: $MODELS_SOURCE, cycle elapsed: ${CYCLE_ELAPSED_PCT}%)"
