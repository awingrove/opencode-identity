# Agent GitHub identity — machine account for every agent session

Runbook for setup, verification, rotation, and per-repository onboarding of
the dedicated machine GitHub account used by agent sessions. GitHub-side
steps (account creation, PAT issuance, repository rulesets) are executed by
the human in a browser — **agents never run with human credentials.**

This runbook moved here from `factory-kit/AGENT-IDENTITY.md` (now a pointer
stub) so that this repo is the single place for setting up and using
OpenCode. It merges the kit's runbook with VitaTrack's rotation and
failure-signature sections.

## Architecture

1. **Machine account:** Agent sessions authenticate to GitHub as a dedicated
   machine account (e.g. `<human>-opencode`), never the human's personal
   account.
2. **Per-shell credential injection:** the `agent-identity` plugin
   (`files/plugins/agent-identity/index.ts`, installed to
   `~/.config/opencode/plugins/agent-identity/`) is OpenCode V2 shape
   (`Plugin.define` + `ctx.shell.hook('create.before')`). On every shell
   creation it injects:
   - `GH_TOKEN` (the machine PAT, read fresh from the token file each time)
   - `GH_CONFIG_DIR` (an isolated directory so `gh` never reads the human's
     `~/.config/gh`)
   - `GIT_AUTHOR_NAME`, `GIT_AUTHOR_EMAIL`, `GIT_COMMITTER_NAME`,
     `GIT_COMMITTER_EMAIL` (the machine account's identity)
3. **Fail-closed sentinel:** when `~/.config/opencode/gh-agent-token` is
   missing, unreadable, or empty, the plugin sets `GH_TOKEN` to a
   fail-closed sentinel string (`__AGENT_TOKEN_FILE_MISSING_...`) and logs
   to stderr, so `git push` / `gh` fail loudly with `401` rather than
   falling through to the human's keyring.
4. **Harness permission backstop:** the config snippet from `install.sh`
   carries V2 `permissions` rules denying `gh auth token`, `gh auth login`,
   `gh auth refresh`, `git credential *`, and `secret-tool` in agent shells
   — the keyring's remaining read paths are blocked at the harness, not
   merely discouraged. (V2 rules are `{action, resource, effect}`,
   last-match-wins; the V1 `permission`/`bash` spelling is deprecated.)
5. **Server-side enforcement:** GitHub repository rulesets (no bypass
   granted to anyone) mechanically reject agent attempts to
   push to `main`, approve PRs, merge PRs without independent human
   approval, force-push, or delete branches.
6. **Per-repo human identity (allowlist):** repos listed in
   `~/.config/opencode/identity-policy.json` skip injection entirely — the
   shell keeps OpenCode's ambient environment, so `gh` falls back to the
   human's keyring and commits use the human's gitconfig. The file is
   **human-owned** (repo content can never add to it), and matching is
   fail-closed. See [Per-repo human identity](#per-repo-human-identity-allowlist).

## One-time machine setup (human)

1. **Create machine account** on GitHub with 2FA enabled.
2. **Issue a classic PAT** from the machine account with **`repo`** and
   **`workflow`** scopes only (no `admin:*`, no `delete_repo`). Classic PATs
   are used because fine-grained PATs cannot write to repositories where the
   account is an outside collaborator.
3. **Write token file:** save the PAT to `~/.config/opencode/gh-agent-token`
   (outside any repository) with mode `chmod 600`.
4. **Run `./install.sh`** from this repo — it installs the plugin and prints
   the config snippet containing the permission backstop rules; merge the
   snippet if you already have an OpenCode config.

## Per-repository GitHub setup (human)

For each repository agents will work in:

1. Ensure the remote `origin` URL uses `https://`, never
   `git@github.com:` SSH — an SSH remote authenticates via the human's SSH
   key and defeats the whole isolation.
2. Invite the machine account as a **write collaborator** on the repo and
   accept the invitation from the machine account.
3. Configure repository **Rulesets** (Settings → Rules → Rulesets,
   Enforcement: **Active**, bypass list: **empty** — nobody, including the
   human, bypasses a ruleset; in an emergency the repository admin switches
   the ruleset off in Settings and back on afterwards):
   - **`human-gates-main`** (target `main`): require PR before merging,
     require ≥ 1 approval, dismiss stale approvals on push, require approval
     from someone other than the last pusher, block force pushes, block
     deletions.
   - **`agent-cannot-touch-anything`** (target `*` all branches): block
     deletions, block force pushes.
   - **`build-must-pass`** (target `main`): require status check `build` to
     pass (strict / up-to-date before merge).
   - Apps adopting the cockpit (factory-kit's `COCKPIT.md`) first allow the
     `pull_request_target` trigger: in Settings, under Actions, open
     Policies and create an enforced policy whose event rule allows that
     event for the cockpit workflow file only — public repositories block
     the event by default, and until it is allowed the cockpit workflow
     fails at startup on every run. The cockpit then adds its `cockpit`
     check to the required checks of `build-must-pass` once calibration is
     done.

No plugin copy is needed per repository: the plugin is installed globally
under `~/.config/opencode/plugins/`, so every session in every directory
gets identity injection. (Repos that predate this — VitaTrack,
stack-orrery, factory-kit — carry their own project-level copy; both load
and inject the same values, which is harmless. **Retire those copies
before relying on the allowlist for them** — the old copies predate the
allowlist and inject the machine seam unconditionally, so they would
override your `identity-policy.json` entry.)

## Per-repo human identity (allowlist)

Some repos are better served by the human's identity — e.g. a personal repo
where agent pushes should be *you*, or a repo where the machine account
hasn't been invited yet. For those, the plugin injects **nothing**: `gh`
falls back to the human's keyring, `GH_CONFIG_DIR` stays unset, and commits
are authored from your gitconfig. The sentinel, the isolated config, and
the permission backstop stay unchanged for every other repo (the backstop
only blocks *token extraction* — normal `gh`/`git push` still work).

**The file:** `~/.config/opencode/identity-policy.json` — seeded empty by
`install.sh`, edited only by you:

```json
{
  "human_identity_repos": [
    "awingrove/some-personal-repo",
    "https://github.com/awingrove/another-repo.git",
    "/home/you/local-only-project"
  ]
}
```

- **Entries:** `owner/repo` shorthand, any GitHub remote URL (https or
  ssh), or an absolute directory path (the cwd must be the path or below
  it).
- **Human-owned on purpose:** the file lives outside any repository, so a
  cloned repo can never add itself and opt into your identity. (A repo can
  still *disable* the plugin via its project config — that's visible in the
  repo, not silent.)
- **Fail-closed:** file missing, invalid JSON, no git remote, or no match
  → machine identity, as everywhere else. Invalid JSON is logged to stderr
  once per shell creation.
- **Rotation of the list:** the plugin caches the file's mtime per cwd, so
  an edit takes effect on the next shell — no OpenCode restart.
- **Note for allowlisted repos:** the permission backstop still applies
  there (it's harness-wide), so `gh auth token` is still denied — but you
  don't need it: the ambient keyring does the work.

## Verification

```bash
GH_TOKEN="$(cat ~/.config/opencode/gh-agent-token)" gh api user --jq .login
```

- Must print the machine account login.
- From an **agent shell in a new OpenCode session**: `echo $GH_TOKEN`
  prints the token and `gh api user` resolves the machine account — no
  explicit `GH_TOKEN=` prefix, proving the plugin injected it. (Observed
  2026-12-28: a *running* session picked up the newly installed plugin
  through live config reload, so don't count on an old session staying
  uninjected.)
- `gh auth token` in an agent shell must be **permission-rejected** before
  `gh` runs (the harness backstop), not print a token.
- Pushing a feature branch and opening a PR succeeds; merging to `main`,
  approving a PR, force-pushing, or deleting a branch returns `4xx` from
  GitHub.
- With the cwd (or its repo) listed in `identity-policy.json`, the same
  checks show the **ambient** environment instead: no `GH_TOKEN`, no
  `GH_CONFIG_DIR`, unset git identity, and `gh api user` resolving the
  human account via the keyring — the override working live.

## Rotation

1. Issue a replacement classic PAT (same scopes as one-time setup step 2)
   and replace the contents of `~/.config/opencode/gh-agent-token` (keep
   mode `600`). The plugin reads the file per shell — the next shell picks
   it up, no OpenCode restart.
2. If any repository CI uses the machine PAT as a secret (e.g.
   `AGENT_GH_TOKEN`), rotate that secret in the same pass, or the
   acceptance checks silently stop enforcing.

## Failure signature

`gh` or `git push` failing `401 Bad credentials` after a token-file problem
means the fail-closed sentinel fired: the plugin logged
`agent-identity: cannot read token file ...` (or `token file ... is empty`)
to stderr at shell creation, and `echo $GH_TOKEN` prints
`__AGENT_TOKEN_FILE_MISSING_...` instead of a token. **The fix is restoring
`~/.config/opencode/gh-agent-token`, not issuing new credentials.**

A `gh api user` resolving the *human* account in a **non-allowlisted**
directory means the plugin didn't load (try a fresh session or a config
reload) or the config lost its `plugins` entry for `agent-identity`. (In
an allowlisted directory the human account is the correct, expected
result.)

## Why the plugin file is `.js` in older repos (`DL-007`)

OpenCode's project-plugin loader scans `.opencode/plugins/*.js` and
`.ts` — a `*.mjs` file is silently never loaded. The 2026-10-03 rename to
`.mjs` disabled identity injection in every session until the defect was
found. This repo's installed copy is `index.ts` (registered via the
`plugins` array, so the extension rule doesn't apply to it), but any
per-repo copy must end in `.js` or `.ts`, never `.mjs`.
