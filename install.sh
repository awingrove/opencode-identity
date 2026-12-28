#!/usr/bin/env bash
# install.sh — one-time installer for the agent identity + Model Budget Router.
#
# Copies the identity plugin, router skill, router plugin, and seed
# preferences into your OpenCode config. After running this, your setup is
# fully local and self-contained: model choices and identity are updated by
# editing files in ~/.config/opencode — never by pulling from this repo.
#
# Machine-account identity for the agent-identity plugin (defaults match
# this machine; override via env):
#   AGENT_GIT_NAME=yourmachine  AGENT_GIT_EMAIL=yourmachine@users.noreply.github.com
#
# Safe to re-run: it refreshes skill/plugin code but NEVER overwrites
# model-preferences.json (unless --force), identity-policy.json, or an
# existing opencode.json(c) — the config is only created, never rewritten.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CONFIG_ROOT="${XDG_CONFIG_HOME:-$HOME/.config}"
DEST="$CONFIG_ROOT/opencode"
FORCE=0

[[ "${1:-}" == "--force" ]] && FORCE=1

AGENT_GIT_NAME="${AGENT_GIT_NAME:-awingrove-opencode}"
AGENT_GIT_EMAIL="${AGENT_GIT_EMAIL:-awingrove-opencode@users.noreply.github.com}"

need() { command -v "$1" >/dev/null 2>&1 || { echo "Error: $1 is required" >&2; exit 1; } }
need cp
need mkdir
need chmod
need sed

echo "Installing agent identity + Model Budget Router into $DEST"

# 1. Skill (code — refreshed on every run)
mkdir -p "$DEST/skills/model-budget-router/scripts"
cp "$HERE/files/skills/model-budget-router/SKILL.md" \
   "$DEST/skills/model-budget-router/SKILL.md"
cp "$HERE/files/skills/model-budget-router/scripts/fetch-go-budget.sh" \
   "$DEST/skills/model-budget-router/scripts/fetch-go-budget.sh"
chmod +x "$DEST/skills/model-budget-router/scripts/fetch-go-budget.sh"

# 2. Plugins (code — refreshed on every run)
mkdir -p "$DEST/plugins/budget-router"
cp "$HERE/files/plugins/budget-router/index.ts" \
   "$DEST/plugins/budget-router/index.ts"
mkdir -p "$DEST/plugins/agent-identity"
sed -e "s|__AGENT_GIT_NAME__|$AGENT_GIT_NAME|g" \
    -e "s|__AGENT_GIT_EMAIL__|$AGENT_GIT_EMAIL|g" \
    "$HERE/files/plugins/agent-identity/index.ts" \
    > "$DEST/plugins/agent-identity/index.ts"

# 2a. Identity policy (human-owned — seeded empty, never overwritten): repos
# listed in human_identity_repos run agent shells with the human's ambient
# identity instead of the machine seam. See docs/agent-identity.md.
POLICY="$DEST/identity-policy.json"
if [[ ! -f "$POLICY" ]]; then
  cp "$HERE/files/identity-policy.json" "$POLICY"
  echo "Seeded $POLICY"
fi

# 2b. Token file (human-only step — warn loudly, never create it ourselves)
if [[ ! -s "$DEST/gh-agent-token" ]]; then
  echo "NOTE: $DEST/gh-agent-token is missing or empty."
  echo "  Until you save the machine-account PAT there (chmod 600), the"
  echo "  agent-identity plugin fails closed: gh/git in agent shells get a"
  echo "  sentinel GH_TOKEN and fail with 401 instead of using your identity."
  echo "  Runbook: docs/agent-identity.md in this repo."
fi

# 3. Seed preferences (yours after install — never clobbered without --force)
if [[ ! -f "$DEST/model-preferences.json" || $FORCE -eq 1 ]]; then
  cp "$HERE/files/model-preferences.json" "$DEST/model-preferences.json"
  echo "Seeded $DEST/model-preferences.json"
else
  echo "Keeping existing $DEST/model-preferences.json (this file is yours — edit it locally)"
fi

# 4. OpenCode config (yours after install — never overwritten, only created)
PLUGIN_URL="file://$DEST/plugins/budget-router"
IDENTITY_PLUGIN_URL="file://$DEST/plugins/agent-identity"
subst() { sed -e "s|__IDENTITY_PLUGIN_URL__|$IDENTITY_PLUGIN_URL|g" -e "s|__PLUGIN_URL__|$PLUGIN_URL|g"; }
CONFIG_JSON="$DEST/opencode.json"
CONFIG_JSONC="$DEST/opencode.jsonc"
if [[ ! -f "$CONFIG_JSONC" && ! -f "$CONFIG_JSON" ]]; then
  subst < "$HERE/files/opencode.jsonc.template" > "$CONFIG_JSONC"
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
  subst < "$HERE/files/opencode.jsonc.template"
fi

# 5. Optional: per-repo free/contributor override template stays in the repo;
#    copy files/budget-policy.template.json into <repo>/.opencode/budget-policy.json
#    if you ever need to force allow/deny per repository.

cat <<EOF

Done. From here on everything is LOCAL — no repo needed. Next steps:

  0. Agent identity — if you haven't already, save the machine-account PAT
     to "$DEST/gh-agent-token" (chmod 600), then in a NEW OpenCode session:
       gh api user --jq .login     # must print the machine account, not you
     Runbook (machine account, PAT, per-repo GitHub rulesets):
       $HERE/docs/agent-identity.md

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
