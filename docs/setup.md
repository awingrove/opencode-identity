# Setup

Step-by-step setup for a human or an agent. The install is one-time; after
step 5 you never need this repo again.

## 1. Prerequisites

- **OpenCode** installed and signed in (`opencode` opens the TUI). If OpenCode
  is new to you: <https://opencode.ai/docs/>
- **An active OpenCode Go subscription** (Go, Go Plus, or Go Teams) —
  subscribe in the [Console](https://opencode.ai/console), then in the TUI run
  `/connect`, choose **OpenCode**, and sign in with your OpenCode account.
- **An OpenCode API key** — a personal key or service-account key from the
  Console. It needs **Models › Read** for the lineup fetch; for the 30-day
  usage CSV it additionally needs **Usage › Read** (owner/admin personal key
  or service-account key).
- **Tools:** `curl`, `jq`, `git`. Optional but recommended: the `gh` CLI,
  authenticated (`gh auth login`) — the router uses it to check repo
  visibility and fails closed (no free models) without it.

## 2. Install

```bash
cd opencode-identity
./install.sh
```

What it does:

- Copies the skill to `~/.config/opencode/skills/model-budget-router/` and
  makes the fetch script executable.
- Copies the plugin to `~/.config/opencode/plugins/budget-router/`.
- Seeds `~/.config/opencode/model-preferences.json` — **only if it doesn't
  exist**. Once seeded it is yours; the installer never touches it again
  without `--force`.
- Writes `~/.config/opencode/opencode.jsonc` — **only if you have no global
  config yet**. If you do, it prints the snippet to merge in yourself:
  the `plugins` registration and the `agents` block assigning Go models to
  the `explore`, `build`, and `escalate` agents.

Config changes apply live — no OpenCode restart needed.

## 3. First fetch

```bash
export OPENCODE_API_KEY="oc_sk_..."   # your OpenCode API key
export OPENCODE_BILLING_DAY=1        # day of month your Go cycle resets

~/.config/opencode/skills/model-budget-router/scripts/fetch-go-budget.sh
```

This writes `~/.config/opencode/go-budget.json`: billing-cycle pace, quota
percentages, and the live model lineup.

**If the quota fetch came back empty** (some keys can't read the usage
endpoint), seed the numbers from the Console's Go subscription page — plain
percentages:

```bash
fetch-go-budget.sh --5h 15 --weekly 40 --monthly 90
```

The router falls back to these cached percentages, marks the snapshot
`quota_source: manual_override`, and refreshes from the live endpoint on
later runs when it can.

## 4. Verify

```bash
# Snapshot looks sane
jq '{quota_source, cycle_elapsed_pct, quota_used_pct}' ~/.config/opencode/go-budget.json

# Live model IDs and caps — check the "agents" models and your preferences
# against these exact IDs
jq -r '.models[] | [.id, (.go.monthly_usage | tostring)] | @tsv' \
  ~/.config/opencode/go-budget.json
```

Then open OpenCode in a **public OSS repo** and check the router end to end:

```text
@model-budget-router check my budget posture and route a routine task
```

The skill calls the `budget-router` tool and reports the 3-line summary
(posture / route / guardrail). In a private or non-GitHub repo the same call
should report free/contributor models as blocked — that's the fail-closed
policy working.

## 5. Updating model choices (local only)

After install, **nothing here requires this repo**. All updates are local:

| What changed | Where to edit |
|---|---|
| Your ranking of models per task type | `~/.config/opencode/model-preferences.json` (`roles`) |
| A model you never want routed (e.g. a "Fast" variant) | same file (`denylist`) |
| Silencing drift alerts for models you've already reviewed | same file (`known_models`) |
| Which model an agent uses by default | `agents` block in `~/.config/opencode/opencode.jsonc` |
| Free/contributor eligibility for one repo | `<repo>/.opencode/budget-policy.json` — copy `files/budget-policy.template.json` there and set `allow_free` |
| Fresh quota/lineup numbers | run the fetch script (or pass `refresh: true` to the tool) |

The router tells you when the Go lineup changes (`lineup_drift` in its
output). React by editing `model-preferences.json` — not by pulling a repo.

## Troubleshooting

- **`no_snapshot` from the tool** — run the fetch script once
  (`~/.config/opencode/skills/model-budget-router/scripts/fetch-go-budget.sh`).
- **Tool not found** — confirm the `plugins` entry in your opencode config
  points at `~/.config/opencode/plugins/budget-router` (a `file://` URL with
  your absolute home path), then `/reload` in the TUI.
- **Free models always blocked** — expected outside public OSS repos, or when
  `gh` isn't installed/authenticated (visibility can't be verified → fail
  closed). Override per repo with `.opencode/budget-policy.json`.
- **Models list empty in the snapshot** — the fetch needs `OPENCODE_API_KEY`
  with Models › Read; without a key it stays `[]`.
- **CSV fetch fails quietly** — the key needs Usage › Read; it's optional and
  doesn't affect routing.

See [how-it-works.md](how-it-works.md) for the full routing and policy rules.
