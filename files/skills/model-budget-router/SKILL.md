---
name: Model Budget Router
description: Check OpenCode Go quota, burn pace, repo OSS free-model eligibility, and live model caps to pick the best-value model or agent before starting a session, large refactor, or hard debugging pass
---

## Workflow

1. **Check budget posture and repo policy first.**
   - Call the `budget-router` tool with `task_type` set to `explore`, `routine`, `refactor`, or `hard_debug`.
   - The tool reports `status: no_snapshot` when the budget file is missing, and `posture: "UNKNOWN"` when quota percentages are not known (fetch failed or never seeded). In either case, get real numbers before routing: run `bash scripts/fetch-go-budget.sh` from this skill's directory, or ask the user for their current 5h / weekly / monthly percentages from the Console's Go subscription page and pass them with `--5h/--weekly/--monthly`. Never seed zeros.
   - Never treat `UNKNOWN` as `HEALTHY`. Under `UNKNOWN` the tool already enforces the $60 cap floor, but you should still tell the user their quota data is missing and show them the `action` field.

2. **Enforce cap-denominator and privacy guardrails.**
   - OpenCode Go percentage burn scales by `request_api_cost / model_monthly_cap`.
   - When posture is `TIGHT` or `CRITICAL`, **never** recommend `$15`, `$20` ("Fast"), or `$30` cap models. Stay on `$60`, `$100`, or `$200` cap tiers.
   - Respect `repo_policy.oss_free_eligible` strictly: only prefer `free` or `contributor` models when `true` (fail closed on unverified visibility or missing OSS license unless explicitly overridden via `.opencode/budget-policy.json`).

3. **Apply context hygiene before escalating.**
   - Never escalate a raw, bloated conversation to `@escalate`.
   - Before handing off a `hard_debug` task, distill the context into:
     - Exact error / failing assertion
     - Minimal file paths + line numbers
     - What has already been ruled out

4. **Surface lineup drift when detected.**
   - If `lineup_drift.new_models_detected` is non-empty, note the new model IDs briefly so they can be reviewed and added to `~/.config/opencode/model-preferences.json`.
   - Model-choice updates are **local**: the user edits `~/.config/opencode/model-preferences.json` in place. Never suggest pulling from or updating a git repo to change model choices.

5. **Report concisely.**
   - Output a 3-line summary before starting work:
     - **Posture:** `HEALTHY` / `TIGHT` / `CRITICAL` (Monthly % vs. Cycle Elapsed %)
     - **Route:** Suggested agent + model
     - **Guardrail:** Cap/context warning + `repo_policy` (`override_used=<bool>`, `visibility_source=<override|cache|gh_cli|none>`)
