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
  or service-account key). The live quota fetch
  (`/inference/go/v1/usage`) works with the **Go subscriber's personal key**
  or a service-account key — some other keys can't read it. If you're not
  sure, run the first fetch and read the warnings it prints; you can always
  seed percentages manually.
- **Tools:** `curl`, `jq`, `git`. **Effectively required: the `gh` CLI,
  authenticated (`gh auth login`)** — the router uses it to verify repo
  visibility, and without it the entire free/contributor model class is
  blocked (fail closed) in every repo. Install it unless you never want
  free models.
- **For agent identity:** a dedicated machine GitHub account and a classic
  PAT (`repo` + `workflow` scopes) saved to
  `~/.config/opencode/gh-agent-token` (mode `600`). This is a human-only
  browser step — see [agent-identity.md](agent-identity.md). If the token
  file doesn't exist yet, install still works: the identity plugin fails
  closed (401s) until you add it.

## 2. Install

```bash
cd opencode-identity
./install.sh
```

What it does:

- Copies the skill to `~/.config/opencode/skills/model-budget-router/` and
  makes the fetch script executable.
- Copies both plugins to `~/.config/opencode/plugins/` — `budget-router`
  (the model picker) and `agent-identity` (machine GitHub identity for every
  agent shell; substitutes your machine-account name/email, override with
  `AGENT_GIT_NAME`/`AGENT_GIT_EMAIL` env vars).
- Warns if `~/.config/opencode/gh-agent-token` is missing or empty — the
  identity plugin then fails closed (401) until you add the PAT.
- Seeds `~/.config/opencode/model-preferences.json` — **only if it doesn't
  exist**. Once seeded it is yours; the installer never touches it again
  without `--force`.
- Seeds `~/.config/opencode/identity-policy.json` — **only if it doesn't
  exist**. This is the human-owned allowlist of repos where agent shells
  may use your identity instead of the machine account
  ([agent-identity.md](agent-identity.md#per-repo-human-identity-allowlist)).
- Writes `~/.config/opencode/opencode.jsonc` — **only if you have no global
  config yet**. If a config already exists, it **names the exact file to edit**:
  - only `opencode.jsonc` exists → merge into `opencode.jsonc`
  - only `opencode.json` exists → merge into `opencode.json`
  - **both exist** → OpenCode merges both, so put the snippet in exactly
    **one** of them (your main settings file), never the same keys in both
  In every case the snippet is the same: the `plugins` registration (both
  plugins), the `permissions` backstop (deny `gh auth token|login|refresh`,
  `git credential *`, `secret-tool` in agent shells), and the `agents` block
  assigning Go models to the `explore`, `build`, and `escalate` agents. Keep
  your existing keys, don't duplicate any.
- **Spelling matters:** the current keys are `plugins` and `agents` (plural).
  Older configs may carry the deprecated V1 spellings `plugin`, `agent`,
  `permission`, or `provider` (singular) — the V2 schema still accepts them
  but you must not add new entries to the deprecated keys. An empty
  `plugin: []` can be left in place or deleted.

Config changes apply live — no OpenCode restart needed. Observed in
practice: a *newly added* plugin file is picked up by running sessions too
when the config reloads (a fresh session is the reliable fallback); see
the verification section in [agent-identity.md](agent-identity.md).

## 3. First fetch

```bash
export OPENCODE_API_KEY="oc_sk_..."   # your OpenCode API key
export OPENCODE_BILLING_DAY=1        # day of month your Go cycle resets

~/.config/opencode/skills/model-budget-router/scripts/fetch-go-budget.sh
```

This writes `~/.config/opencode/go-budget.json`: billing-cycle pace, quota
percentages, and the live model lineup. Read the output — the script now
**warns loudly** when a fetch fails (bad or unscoped key) instead of failing
silently, and it **keeps the previously fetched lineup** when the lineup
fetch fails, so a flaky key never erases a good snapshot.

**If the quota fetch failed** (the script warns, and `quota_source` is
`quota_fetch_failed`), take the numbers from the Console's Go subscription
page — plain percentages — and seed them:

```bash
fetch-go-budget.sh --5h 10 --weekly 35 --monthly 55
```

These example values land in `HEALTHY` posture. **Never seed zeros**: an
unknown quota routes as `posture: UNKNOWN` (fail-closed — only $60+ cap
tiers and OSS-eligible free models, plus a clear `action` telling the agent
to get real numbers), while fake zeros would falsely signal a fresh month.

The router falls back to cached percentages between runs, marks the snapshot
`quota_source: manual_override` when you seed manually, and returns to the
live endpoint on later runs when it can.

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

**No TUI available, or no public OSS repo at hand?** The minimum meaningful
verification without a TUI: confirm the snapshot fields above, confirm the
`budget-router` tool is registered (`opencode` starts without plugin errors,
and `/reload` after config edits), and — in any local git repo — reason
through what the tool will report: with `gh` unauthenticated it must block
free/contributor models (`gh_visibility_unverified_fail_closed`), and with
quota numbers missing it must report `posture: UNKNOWN`. If you want the
positive path (free models allowed), any public GitHub repo of yours with a
recognized OSS license at its root will do.

**On the skill's name:** the frontmatter `name: Model Budget Router` is only
a display label — OpenCode derives the skill ID from the directory, so
`@model-budget-router` (the directory name) is always the right way to
invoke it.

## 5. Updating model choices (local only)

After install, **nothing here requires this repo**. All updates are local:

| What changed | Where to edit |
|---|---|
| Your ranking of models per task type | `~/.config/opencode/model-preferences.json` (`roles`) |
| A model you never want routed (e.g. a "Fast" variant) | same file (`denylist`) |
| Silencing drift alerts for models you've already reviewed | same file (`known_models`) |
| Which model an agent uses by default | `agents` block in your opencode config (`opencode.json` or `opencode.jsonc`) |
| Free/contributor eligibility for one repo | `<repo>/.opencode/budget-policy.json` — copy `files/budget-policy.template.json` there and set `allow_free` |
| Fresh quota/lineup numbers | run the fetch script (or pass `refresh: true` to the tool) |

The router tells you when the Go lineup changes (`lineup_drift` in its
output). React by editing `model-preferences.json` — not by pulling a repo.

## Troubleshooting

- **`no_snapshot` from the tool** — run the fetch script once
  (`~/.config/opencode/skills/model-budget-router/scripts/fetch-go-budget.sh`).
- **`posture: UNKNOWN`** — quota percentages are missing (fetch failed or
  never seeded). This is fail-closed by design: only $60+ cap tiers and
  OSS-eligible free models are recommended until you seed real numbers from
  the Console. The tool's `action` field says what to do.
- **Tool not found** — confirm the `plugins` entry in your opencode config
  points at `~/.config/opencode/plugins/budget-router` (a `file://` URL with
  your absolute home path), then `/reload` in the TUI.
- **Moved to a new machine or home directory?** the `plugins` URL is an
  absolute `file://` path — re-run this repo's `install.sh` on the new
  machine, or update the URL in your opencode config to the new location.
- **Auto-refresh inside OpenCode doesn't fetch live data** — the tool's
  auto-refresh runs in the OpenCode background service, whose environment is
  not your shell's. Either make the service see `OPENCODE_API_KEY`
  (see OpenCode's service docs), or run the fetch script yourself / from
  cron; the tool happily uses the cached snapshot.
- **Free models always blocked** — expected outside public OSS repos, or when
  `gh` isn't installed/authenticated (visibility can't be verified → fail
  closed). Override per repo with `.opencode/budget-policy.json`.
- **Models list empty in the snapshot** — the fetch needs `OPENCODE_API_KEY`
  with Models › Read; a key without that scope produces the same empty list
  (the script prints a warning). The previous lineup is kept on failure, so
  an empty list on a first run means the fetch never succeeded.
- **CSV fetch fails quietly** — the key needs Usage › Read; it's optional and
  doesn't affect routing.

See [how-it-works.md](how-it-works.md) for the full routing and policy rules.
