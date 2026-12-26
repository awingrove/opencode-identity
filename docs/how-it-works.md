# How it works

The Model Budget Router answers one question before work starts: *which Go
model should run this, given my remaining allowance and this repo's privacy
posture?* It runs as a tool (`budget-router`, registered by the plugin) that
an agent calls via the `model-budget-router` skill.

## The burn math

Go gives you a shared monthly allowance. Every request's percentage cost is:

```
pct_of_month_used = request_api_cost / model_monthly_cap
```

A model's monthly cap is what your plan covers if you used only that model
(`go.monthly_usage` in the lineup fetch). So:

- $1.50 of usage on a **$15-cap** model burns 10% of your month.
- The same $1.50 on a **$60-cap** model burns 2.5%.
- **$20-cap "Fast" variants burn 3×–10× faster per dollar** than their
  standard counterparts — that's why they ship in the default `denylist`.

Higher cap tiers are not "more expensive": they're *cheaper per unit of
allowance*, because Go negotiated better bulk rates on them. Strength still
matters — the `hard_debug` role prefers `glm-5.3` (the only $200-cap model on
Go) and the $60/$100-cap tier (`kimi-k3.1-pro`, `hy4-flash`,
`deepseek-v4.1-flash`, …) precisely because their caps make heavy reasoning
affordable. Note: several models that *read* like premium tiers are $15-cap
(`step-5`, `glm-5.4`, `qwen4-max`, `deepseek-v4-pro`) — fine when HEALTHY,
filtered out automatically when TIGHT/CRITICAL. The seed's `known_models` and
role lists are verified against the live `/inference/go/v1/models` lineup as
of 2026-12-26.

## Posture

Computed from the snapshot each call:

| Posture | Trigger |
|---|---|
| `UNKNOWN` | monthly percentage missing (fetch failed or never seeded) — fail-closed |
| `HEALTHY` | none of the below |
| `TIGHT` | monthly ≥ 70%, or weekly ≥ 65%, or burn pace more than 10 points ahead of the billing cycle elapsed |
| `CRITICAL` | monthly ≥ 85%, or weekly ≥ 85%, or 5h ≥ 80% |

`pace_delta_pct` = monthly% − cycle_elapsed%. Ahead of the calendar = you'll
run out before reset. When posture isn't HEALTHY the router enforces a
**$60 cap floor** (`min_cap_enforced` in its output): only $60/$100/$200
tiers and free-eligible models are recommended.

`UNKNOWN` is the fail-closed posture for missing data: if the monthly meter
isn't known, the router refuses to assume the month is fresh. It enforces
the same $60 cap floor as TIGHT/CRITICAL, reports `quota_known` flags, and
emits an `action` field telling the agent exactly how to get real numbers.
Zeros are never an acceptable substitute for unknowns — the fetch script
warns on failure and the router keeps reporting `UNKNOWN` until real
percentages arrive.

## Routing

Four task types map to agents and preference lists:

| Task type | Agent | Ranked by |
|---|---|---|
| `explore` | `@explore` | `model-preferences.json` → cheap names → caps |
| `routine` | `@build` | same |
| `refactor` | `@build` | preferences → caps |
| `hard_debug` | `@escalate` | preferences → caps (strong reasoning tiers) |

Your `roles` lists in `~/.config/opencode/model-preferences.json` are the
primary ranking; entries are matched as substrings of live model IDs, in
order. The `denylist` removes models outright. On OSS-eligible repos, free
models float to the top for explore/routine (and refactor when tight) — they
cost no allowance at all.

## The fail-closed repo policy

Free/contributor Go models (SubQ Savant 1.4 Free, Beam Contributor, Iceman
Contributor Free) trade zero allowance for **training/retention terms** —
contributor models explicitly use your prompts and completions to improve the
model. So the router only allows them when it can *prove* the repo is safe
to share:

1. A `.opencode/budget-policy.json` override with `allow_free` settles it
   either way (`visibility_source: override`).
2. Otherwise the repo must be a **public GitHub** repo — verified via `gh`
   (24h visibility cache in `~/.config/opencode/cache/gh-repo-visibility.json`).
   No `gh`, no origin remote, non-GitHub remote, or an unverifiable answer ⇒
   **fail closed**: no free/contributor models.
3. And the repo must have a **recognized OSS license** at its root (MIT,
   Apache, GPL/LGPL/AGPL, BSD, MPL, ISC, Unlicense, CC0).

Every call reports the verdict in `repo_policy`, including the reason code
(`github_repo_private_or_unknown`, `no_recognized_oss_license`, …) so the
agent can explain it. A model's `go.training` flag marks it contributor-like
regardless of its name.

## Drift

Go's lineup changes. Each model in the fetched lineup is compared against
`known_models` in your preferences; anything new appears in
`lineup_drift.new_models_detected` with the action: review it and edit
`~/.config/opencode/model-preferences.json` **locally**. The repo you
installed from is not involved — that's by design.

## Data flow

```
fetch-go-budget.sh (manual, cron, or auto-invoked by the tool when stale >6h)
  ├── GET /inference/go/v1/models        → lineup, caps, training flags
  ├── GET /inference/go/v1/usage         → rolling/weekly/monthly percent
  ├── GET /console/api/v2/usage/export   → 30-day CSV (optional)
  └── billing-day arithmetic              → cycle_elapsed_pct
        ↓
~/.config/opencode/go-budget.json
        ↓
budget-router tool  +  model-preferences.json  +  repo policy (git/gh/licenses)
        ↓
3-line summary: posture / route / guardrail
```

The tool auto-runs the fetch when the snapshot is older than 6 hours or
`refresh: true` is passed, and silently falls back to the cached snapshot
when offline. The fetch script itself is fail-loud and fail-safe: it prints a
warning whenever a keyed fetch fails (bad or unscoped key), and it preserves
the previously fetched lineup on lineup-fetch failure — a flaky key degrades
routing loudly, never silently, and never erases good data.
