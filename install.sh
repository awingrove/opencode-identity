#!/usr/bin/env bash
# install.sh — one-time installer for the Model Budget Router.
#
# Copies the skill, plugin, and seed preferences into your OpenCode config.
# After running this, your setup is fully local and self-contained:
# model choices are updated by editing files in ~/.config/opencode —
# never by pulling from this repo.
#
# Safe to re-run: it refreshes skill/plugin code but NEVER overwrites
# model-preferences.json or an existing opencode.json(c) without --force.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CONFIG_ROOT="${XDG_CONFIG_HOME:-$HOME/.config}"
DEST="$CONFIG_ROOT/opencode"
FORCE=0

[[ "${1:-}" == "--force" ]] && FORCE=1

need() { command -v "$1" >/dev/null 2>&1 || { echo "Error: $1 is required" >&2; exit 1; } }
need cp
need mkdir
need chmod
need sed

echo "Installing Model Budget Router into $DEST"

# 1. Skill (code — refreshed on every run)
mkdir -p "$DEST/skills/model-budget-router/scripts"
cp "$HERE/files/skills/model-budget-router/SKILL.md" \
   "$DEST/skills/model-budget-router/SKILL.md"
cp "$HERE/files/skills/model-budget-router/scripts/fetch-go-budget.sh" \
   "$DEST/skills/model-budget-router/scripts/fetch-go-budget.sh"
chmod +x "$DEST/skills/model-budget-router/scripts/fetch-go-budget.sh"

# 2. Plugin (code — refreshed on every run)
mkdir -p "$DEST/plugins/budget-router"
cp "$HERE/files/plugins/budget-router/index.ts" \
   "$DEST/plugins/budget-router/index.ts"

# 3. Seed preferences (yours after install — never clobbered without --force)
if [[ ! -f "$DEST/model-preferences.json" || $FORCE -eq 1 ]]; then
  cp "$HERE/files/model-preferences.json" "$DEST/model-preferences.json"
  echo "Seeded $DEST/model-preferences.json"
else
  echo "Keeping existing $DEST/model-preferences.json (this file is yours — edit it locally)"
fi

# 4. OpenCode config (yours after install — never overwritten, only created)
PLUGIN_URL="file://$DEST/plugins/budget-router"
CONFIG_JSON="$DEST/opencode.json"
CONFIG_JSONC="$DEST/opencode.jsonc"
if [[ ! -f "$CONFIG_JSONC" && ! -f "$CONFIG_JSON" ]]; then
  sed "s|__PLUGIN_URL__|$PLUGIN_URL|g" \
    "$HERE/files/opencode.jsonc.template" > "$CONFIG_JSONC"
  echo "Wrote $CONFIG_JSONC"
else
  if [[ -f "$CONFIG_JSONC" && ! -f "$CONFIG_JSON" ]]; then
    echo "Existing OpenCode config: $CONFIG_JSONC"
    echo "Merge the snippet below into $CONFIG_JSONC — keep the keys you already have, don't duplicate any:"
  elif [[ -f "$CONFIG_JSON" && ! -f "$CONFIG_JSONC" ]]; then
    echo "Existing OpenCode config: $CONFIG_JSON"
    echo "Merge the snippet below into $CONFIG_JSON — keep the keys you already have, don't duplicate any:"
  else
    echo "You have BOTH config files:"
    echo "  $CONFIG_JSON"
    echo "  $CONFIG_JSONC"
    echo "OpenCode merges both, so put the snippet in exactly ONE of them —"
    echo "your main settings file ($CONFIG_JSON) is the natural place."
    echo "Never put the same keys in both files."
  fi
  cat <<EOF

EOF
  sed "s|__PLUGIN_URL__|$PLUGIN_URL|g" "$HERE/files/opencode.jsonc.template"
fi

# 5. Optional: per-repo free/contributor override template stays in the repo;
#    copy files/budget-policy.template.json into <repo>/.opencode/budget-policy.json
#    if you ever need to force allow/deny per repository.

cat <<EOF

Done. From here on everything is LOCAL — no repo needed. Next steps:

  1. export OPENCODE_API_KEY="oc_sk_..."     # personal or service-account key
     export OPENCODE_BILLING_DAY=1           # day your Go cycle resets

  2. First fetch — run it plain and read the output:
       "$DEST/skills/model-budget-router/scripts/fetch-go-budget.sh"

     If it warns that the quota fetch failed, take your REAL percentages
     from the Console (Go subscription page) and seed those — never zeros:
       "$DEST/skills/model-budget-router/scripts/fetch-go-budget.sh" --5h <pct> --weekly <pct> --monthly <pct>

     Until real numbers exist the router reports posture UNKNOWN and only
     recommends \$60+ cap tiers (and OSS-eligible free models) — it will not
     pretend your month is fresh.

  3. Verify the live model IDs and each model's cap:
       jq -r '.models[] | [.id, (.go.monthly_usage | tostring)] | @tsv' "$DEST/go-budget.json"
     Fix any mismatched IDs in the "agents" block of your opencode config
     and in "$DEST/model-preferences.json".

  4. Run OpenCode in a repo and route work through the skill:
       @model-budget-router check my budget posture before we start
EOF
