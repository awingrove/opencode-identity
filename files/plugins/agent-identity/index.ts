/**
 * agent-identity — GitHub identity isolation for agent sessions.
 *
 * Injects the machine account's credential seam into every shell an OpenCode
 * session creates:
 *   - GH_TOKEN: the machine PAT from ~/.config/opencode/gh-agent-token,
 *     re-read per shell (rotation needs no restart). Missing/unreadable/empty
 *     file → fail-closed sentinel so git push / gh fail loudly with 401
 *     instead of falling through to the human's keyring.
 *   - GH_CONFIG_DIR: an isolated directory so `gh` never reads the human's
 *     ~/.config/gh.
 *   - GIT_AUTHOR_NAME/EMAIL, GIT_COMMITTER_NAME/EMAIL: the machine account's
 *     git identity, so commits are never authored as the human.
 *
 * Per-repo human-identity allowlist: ~/.config/opencode/identity-policy.json
 * (human-owned — repo content can never add to it) may list repos where the
 * plugin injects NOTHING, leaving the shell on OpenCode's own environment:
 * gh falls back to the human's keyring and commits use the human's gitconfig.
 * Matching is fail-closed: file missing/invalid, no git remote, or no match
 * → machine identity, as everywhere else. See docs/agent-identity.md.
 *
 * OpenCode V2 plugin API: Plugin.define + ctx.shell.hook('create.before').
 * The companion config snippet (files/opencode.jsonc.template) adds the
 * harness permission backstop (deny gh auth token|login|refresh,
 * git credential *, secret-tool, and edits to the identity files) — see
 * docs/agent-identity.md.
 *
 * PINS: `gh api user` in a fresh agent session resolving the machine
 * account — and a missing token file producing a 401, never the human's
 * identity.
 *
 * The __AGENT_GIT_NAME__/__AGENT_GIT_EMAIL__ placeholders are substituted
 * by install.sh at install time (machine-account handle/email).
 */
import { Plugin } from "@opencode/plugin"
import { execFileSync } from "node:child_process"
import { readFileSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

/** Machine git identity — substituted by install.sh. */
export const AGENT_GIT_NAME = "__AGENT_GIT_NAME__"
export const AGENT_GIT_EMAIL = "__AGENT_GIT_EMAIL__"

/** Fail-closed when the token file is missing/empty: gh/git get a 401, not the human's keyring. */
export const SENTINEL_TOKEN =
  "__AGENT_TOKEN_FILE_MISSING_see_opencode-identity/docs/agent-identity.md"

export const AGENT_GH_CONFIG_DIR = join(homedir(), ".config/opencode/gh-agent-config")

const DEFAULT_TOKEN_FILE = ".config/opencode/gh-agent-token"
const DEFAULT_POLICY_FILE = ".config/opencode/identity-policy.json"

const tokenFilePath = (): string =>
  process.env.AGENT_GH_TOKEN_FILE || join(homedir(), DEFAULT_TOKEN_FILE)

const policyFilePath = (): string =>
  process.env.AGENT_IDENTITY_POLICY_FILE || join(homedir(), DEFAULT_POLICY_FILE)

/** Inject the machine identity seam into a shell's env. Exported for tests. */
export const injectAgentIdentity = (env: Record<string, string | undefined>): void => {
  const tokenFile = tokenFilePath()
  let token: string
  try {
    token = readFileSync(tokenFile, "utf8").trim()
  } catch {
    token = SENTINEL_TOKEN
    console.error(
      `agent-identity: cannot read token file "${tokenFile}"; injecting fail-closed sentinel GH_TOKEN. Fix per opencode-identity docs/agent-identity.md.`,
    )
  }
  if (!token) {
    token = SENTINEL_TOKEN
    console.error(
      `agent-identity: token file "${tokenFile}" is empty; injecting fail-closed sentinel GH_TOKEN. Fix per opencode-identity docs/agent-identity.md.`,
    )
  }
  env.GH_TOKEN = token
  env.GH_CONFIG_DIR = AGENT_GH_CONFIG_DIR
  env.GIT_AUTHOR_NAME = AGENT_GIT_NAME
  env.GIT_AUTHOR_EMAIL = AGENT_GIT_EMAIL
  env.GIT_COMMITTER_NAME = AGENT_GIT_NAME
  env.GIT_COMMITTER_EMAIL = AGENT_GIT_EMAIL
}

// --- Per-repo human-identity allowlist -------------------------------------

export interface IdentityPolicy {
  human_identity_repos?: string[]
}

/**
 * Normalize a repo reference for comparison. Accepts GitHub https/ssh remotes
 * and `owner/repo` shorthand (all → `github.com/<owner>/<repo>`), absolute
 * directory paths, and `~/...` paths. Exported for tests.
 */
export const normalizeRepoRef = (raw: string): string => {
  let s = raw.trim().replace(/\/+$/, "").replace(/\.git$/, "")
  if (s.startsWith("~/")) s = join(homedir(), s.slice(1))
  const gh = s.match(
    /^(?:https?:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([^/\s]+\/[^/\s]+)$/,
  )
  if (gh) return `github.com/${gh[1]}`
  if (!s.startsWith("/") && !s.includes(":") && /^[\w.-]+\/[\w.-]+$/.test(s)) {
    return `github.com/${s}`
  }
  if (/^https?:\/\//.test(s)) return s.replace(/^https?:\/\//, "")
  return s
}

/** The cwd's repository origin URL, or null (no git / no remote / error). */
const gitOrigin = (cwd: string): string | null => {
  try {
    const top = execFileSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], {
      encoding: "utf8",
      timeout: 3000,
    }).trim()
    if (!top) return null
    return (
      execFileSync("git", ["-C", top, "remote", "get-url", "origin"], {
        encoding: "utf8",
        timeout: 3000,
      }).trim() || null
    )
  } catch {
    return null
  }
}

const allowCache = new Map<string, { mtimeMs: number; allowed: boolean }>()

/**
 * True when this cwd is listed in the human-owned identity policy and may
 * run with the human's ambient identity. Fail-closed: any missing/invalid
 * input means false (machine identity). Exported for tests.
 */
export const allowsHumanIdentity = (cwd: string): boolean => {
  const file = policyFilePath()
  let mtimeMs: number
  try {
    mtimeMs = statSync(file).mtimeMs
  } catch {
    return false // no policy file → no exceptions
  }
  const hit = allowCache.get(cwd)
  if (hit && hit.mtimeMs === mtimeMs) return hit.allowed

  let allowed = false
  try {
    const policy = JSON.parse(readFileSync(file, "utf8")) as IdentityPolicy
    const entries = Array.isArray(policy?.human_identity_repos)
      ? policy.human_identity_repos.filter((e): e is string => typeof e === "string")
      : []
    if (entries.length > 0) {
      const refs = entries.map(normalizeRepoRef)
      // Path entries: cwd is the entry or below it.
      allowed = refs.some(
        (e) => e.startsWith("/") && (cwd === e || cwd.startsWith(e.endsWith("/") ? e : e + "/")),
      )
      // Remote entries: only shell out to git if any entry could match one.
      if (!allowed && refs.some((e) => !e.startsWith("/"))) {
        // Remote entries: the cwd's repo origin must match.
        const origin = gitOrigin(cwd)
        if (origin) {
          const norm = normalizeRepoRef(origin)
          allowed = refs.some((e) => !e.startsWith("/") && e === norm)
        }
      }
    }
  } catch (err) {
    console.error(
      `agent-identity: cannot parse identity policy "${file}" (strict JSON, no comments); treating as no exceptions. ${err}`,
    )
    allowed = false
  }
  allowCache.set(cwd, { mtimeMs, allowed })
  return allowed
}

/**
 * Decide the identity seam for a shell being created in `cwd`.
 * Human-identity repos get NOTHING injected (env untouched → ambient human
 * credentials); everything else gets the machine seam, fail-closed.
 * Returns which path was taken, for tests and logging. Exported for tests.
 */
export const applyShellIdentity = (
  env: Record<string, string | undefined>,
  cwd: string,
): "human" | "machine" => {
  if (allowsHumanIdentity(cwd)) return "human"
  injectAgentIdentity(env)
  return "machine"
}

export default Plugin.define({
  id: "agent-identity",
  async setup(ctx) {
    await ctx.shell.hook("create.before", (event) => {
      applyShellIdentity(event.env, event.cwd)
    })
  },
})
