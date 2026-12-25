/**
 * budget-router — dynamic OpenCode Go model picker.
 *
 * Registers the `budget-router` tool, which combines:
 *   - quota posture from ~/.config/opencode/go-budget.json (written by the
 *     fetch-go-budget.sh script in the model-budget-router skill),
 *   - the live Go lineup and each model's monthly usage cap,
 *   - a fail-closed repo policy: free/contributor models are only eligible
 *     on public GitHub repos with a recognized OSS license (or an explicit
 *     .opencode/budget-policy.json override),
 *   - the user's ranked preferences in ~/.config/opencode/model-preferences.json.
 *
 * OpenCode V2 plugin API: Plugin.define + ctx.tool.transform.
 */
import { Plugin } from "@opencode/plugin"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"

type TaskType = "explore" | "routine" | "refactor" | "hard_debug"

/** One entry of GET /inference/go/v1/models (OpenAI list shape + models.dev + Go fields). */
interface LiveModel {
  id: string
  object?: string
  name?: string
  type?: string
  /** Documented Go extension: monthly usage limit per plan, training flag, zdr, regions. */
  go?: {
    monthly_usage?: number | Record<string, number>
    training?: boolean
    zdr?: boolean
    limited_regions?: boolean
  }
}

interface BudgetSnapshot {
  updated_at: string
  quota_source: string
  cycle_elapsed_pct: number
  quota_used_pct: {
    five_hour: number | null
    weekly: number | null
    monthly: number | null
  }
  models: LiveModel[]
}

interface ModelPreferences {
  roles: Record<TaskType, string[]>
  denylist?: string[]
  known_models?: string[]
}

interface RepoPolicy {
  repo_root: string | null
  remote_url: string | null
  is_public_github: boolean
  has_oss_license: boolean
  license_hints: string[]
  oss_free_eligible: boolean
  override_used: boolean
  visibility_source: "override" | "cache" | "gh_cli" | "none"
  reason: string
}

interface RepoBudgetPolicyOverride {
  allow_free?: boolean
}

interface GhVisibilityCacheEntry {
  is_private: boolean
  checked_at: string
}

type GhVisibilityCache = Record<string, GhVisibilityCacheEntry>

const CONFIG_DIR = join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "opencode")
const BUDGET_PATH = join(CONFIG_DIR, "go-budget.json")
const PREFS_PATH = join(CONFIG_DIR, "model-preferences.json")
const GH_CACHE_PATH = join(CONFIG_DIR, "cache", "gh-repo-visibility.json")
const FETCH_SCRIPT = join(CONFIG_DIR, "skills", "model-budget-router", "scripts", "fetch-go-budget.sh")
const GH_CACHE_TTL_MS = 24 * 60 * 60 * 1000

/**
 * A model's monthly usage cap in dollars. Read from the documented `go.monthly_usage`
 * field of the Go model list. It may be a plain number or a per-plan object
 * (e.g. { go: 15, "go-plus": 45 }); when per-plan, the plain `go` plan value is
 * used as the conservative baseline. Verify the live shape after your first
 * fetch with: jq '.data[0].go' ~/.config/opencode/go-budget.json
 */
function getCap(m: LiveModel): number | null {
  const mu = m.go?.monthly_usage
  if (typeof mu === "number") return mu
  if (mu && typeof mu === "object") {
    const plan = mu as Record<string, number>
    return plan.go ?? plan["go-plus"] ?? plan.go_plus ?? plan["go-teams"] ?? plan.go_teams ?? null
  }
  return null
}

/** Contributor/free detection: id heuristics plus the documented `go.training` flag. */
function isFreeOrContributor(m: LiveModel): boolean {
  return /\b(free|contributor)\b/i.test(m.id) || m.go?.training === true
}

function isChatModel(m: LiveModel): boolean {
  return m.type === undefined || m.type === "chat"
}

function isCheapByName(id: string): boolean {
  return /flash|mini|lite|haiku|free|fast/i.test(id)
}

function isStale(isoDate: string, maxHours = 6): boolean {
  const ageMs = Date.now() - new Date(isoDate).getTime()
  return Number.isNaN(ageMs) || ageMs > maxHours * 3600 * 1000
}

function readRepoOverride(repoRoot: string): RepoBudgetPolicyOverride | null {
  const overridePath = join(repoRoot, ".opencode", "budget-policy.json")
  if (!existsSync(overridePath)) return null
  try {
    const parsed = JSON.parse(readFileSync(overridePath, "utf-8"))
    if (parsed && typeof parsed === "object") return parsed as RepoBudgetPolicyOverride
  } catch {
    // Malformed override should not crash routing
  }
  return null
}

function readGhVisibilityCache(slug: string): boolean | null {
  if (!existsSync(GH_CACHE_PATH)) return null
  try {
    const cache = JSON.parse(readFileSync(GH_CACHE_PATH, "utf-8")) as GhVisibilityCache
    const entry = cache[slug.toLowerCase()]
    if (!entry || typeof entry.is_private !== "boolean" || !entry.checked_at) return null
    const ageMs = Date.now() - new Date(entry.checked_at).getTime()
    if (Number.isNaN(ageMs) || ageMs < 0 || ageMs >= GH_CACHE_TTL_MS) return null
    return entry.is_private
  } catch {
    return null
  }
}

function writeGhVisibilityCache(slug: string, isPrivate: boolean): void {
  try {
    mkdirSync(join(CONFIG_DIR, "cache"), { recursive: true })
    let cache: GhVisibilityCache = {}
    if (existsSync(GH_CACHE_PATH)) {
      try {
        cache = JSON.parse(readFileSync(GH_CACHE_PATH, "utf-8")) as GhVisibilityCache
      } catch {
        cache = {}
      }
    }
    cache[slug.toLowerCase()] = { is_private: isPrivate, checked_at: new Date().toISOString() }
    writeFileSync(GH_CACHE_PATH, JSON.stringify(cache, null, 2), "utf-8")
  } catch {
    // Non-fatal cache write failure
  }
}

function detectRepoPolicy(cwd: string): RepoPolicy {
  const deny = (reason: string, extra: Partial<RepoPolicy> = {}): RepoPolicy => ({
    repo_root: null,
    remote_url: null,
    is_public_github: false,
    has_oss_license: false,
    license_hints: [],
    oss_free_eligible: false,
    override_used: false,
    visibility_source: "none",
    reason,
    ...extra,
  })

  let repoRoot = ""
  try {
    repoRoot = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd,
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 3000,
    })
      .toString()
      .trim()
  } catch {
    return deny("not_a_git_repo")
  }

  let remoteUrl: string | null = null
  try {
    remoteUrl = execFileSync("git", ["remote", "get-url", "origin"], {
      cwd: repoRoot,
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 3000,
    })
      .toString()
      .trim()
  } catch {
    remoteUrl = null
  }

  const override = readRepoOverride(repoRoot)
  if (override && typeof override.allow_free === "boolean") {
    return {
      repo_root: repoRoot,
      remote_url: remoteUrl,
      is_public_github: false,
      has_oss_license: false,
      license_hints: [],
      oss_free_eligible: override.allow_free,
      override_used: true,
      visibility_source: "override",
      reason: override.allow_free
        ? "repo_policy_override_allow_free"
        : "repo_policy_override_deny_free",
    }
  }

  if (!remoteUrl) {
    return deny("no_origin_remote", { repo_root: repoRoot })
  }

  const ghMatch = remoteUrl.match(/github\.com[:/]([^/]+\/[^/.]+?)(?:\.git)?$/i)
  if (!ghMatch) {
    return deny("remote_not_github", { repo_root: repoRoot, remote_url: remoteUrl })
  }

  const slug = ghMatch[1]
  const cachedIsPrivate = readGhVisibilityCache(slug)
  let isPublicGithub = false
  let visibilitySource: RepoPolicy["visibility_source"] = "gh_cli"

  if (cachedIsPrivate !== null) {
    isPublicGithub = !cachedIsPrivate
    visibilitySource = "cache"
  } else {
    try {
      const out = execFileSync(
        "gh",
        ["repo", "view", slug, "--json", "isPrivate", "--jq", ".isPrivate"],
        {
          cwd: repoRoot,
          stdio: ["ignore", "pipe", "ignore"],
          timeout: 5000,
        },
      )
        .toString()
        .trim()

      if (out !== "true" && out !== "false") {
        return deny("gh_visibility_unverified_fail_closed", {
          repo_root: repoRoot,
          remote_url: remoteUrl,
        })
      }

      const isPrivate = out === "true"
      writeGhVisibilityCache(slug, isPrivate)
      isPublicGithub = !isPrivate
      visibilitySource = "gh_cli"
    } catch {
      return deny("gh_visibility_unverified_fail_closed", {
        repo_root: repoRoot,
        remote_url: remoteUrl,
      })
    }
  }

  if (!isPublicGithub) {
    return deny("github_repo_private_or_unknown", {
      repo_root: repoRoot,
      remote_url: remoteUrl,
      visibility_source: visibilitySource,
    })
  }

  const files = readdirSync(repoRoot)
  const licenseFiles = files.filter((f) => /^(license|copying|unlicense)(\..*)?$/i.test(f))
  const licenseHints: string[] = []

  for (const lf of licenseFiles.slice(0, 3)) {
    try {
      const head = readFileSync(resolve(repoRoot, lf), "utf-8").slice(0, 2000)
      if (
        /mit license|apache license|gnu (general|lesser|affero) public license|bsd \d-clause|mozilla public license|isc license|unlicense|creative commons zero/i.test(
          head,
        )
      ) {
        licenseHints.push(lf)
      }
    } catch {
      // ignore unreadable license file
    }
  }

  if (licenseHints.length === 0) {
    return deny("no_recognized_oss_license", {
      repo_root: repoRoot,
      remote_url: remoteUrl,
      is_public_github: true,
      visibility_source: visibilitySource,
    })
  }

  return {
    repo_root: repoRoot,
    remote_url: remoteUrl,
    is_public_github: true,
    has_oss_license: true,
    license_hints: licenseHints,
    oss_free_eligible: true,
    override_used: false,
    visibility_source: visibilitySource,
    reason: "public_github_with_oss_license",
  }
}

interface RouterArgs {
  task_type: TaskType
  refresh?: boolean
}

export default Plugin.define({
  id: "budget-router",
  async setup(ctx) {
    // The plugin's location is the project the session is working in; use it
    // (not process.cwd()) when detecting the repo's OSS policy.
    const locationDir = ctx.location.directory

    await ctx.tool.transform((editor) => {
      editor.add({
        name: "budget-router",
        description:
          "Dynamically pick the best-value live OpenCode Go model based on quota posture, model caps, repo OSS privacy policy, and user preferences.",
        input: {
          type: "object",
          properties: {
            task_type: {
              type: "string",
              enum: ["explore", "routine", "refactor", "hard_debug"],
              description: "Type of work to route",
            },
            refresh: {
              type: "boolean",
              description: "Force a fresh fetch via fetch-go-budget.sh before routing",
            },
          },
          required: ["task_type"],
          additionalProperties: false,
        },
        execute: async (rawInput) => {
          const args = rawInput as RouterArgs

          let snapshot: BudgetSnapshot | null = existsSync(BUDGET_PATH)
            ? JSON.parse(readFileSync(BUDGET_PATH, "utf-8"))
            : null

          if ((args.refresh || !snapshot || isStale(snapshot.updated_at)) && existsSync(FETCH_SCRIPT)) {
            try {
              execFileSync("bash", [FETCH_SCRIPT], { stdio: "pipe", timeout: 15_000 })
              snapshot = JSON.parse(readFileSync(BUDGET_PATH, "utf-8"))
            } catch {
              // Fall through to cached snapshot if offline
            }
          }

          if (!snapshot) {
            return {
              content: JSON.stringify(
                { status: "no_snapshot", action: `Run ${FETCH_SCRIPT}` },
                null,
                2,
              ),
            }
          }

          const prefs: ModelPreferences = existsSync(PREFS_PATH)
            ? JSON.parse(readFileSync(PREFS_PATH, "utf-8"))
            : { roles: { explore: [], routine: [], refactor: [], hard_debug: [] }, known_models: [] }

          const repoPolicy = detectRepoPolicy(locationDir)

          const q5h = snapshot.quota_used_pct.five_hour ?? 0
          const qWeek = snapshot.quota_used_pct.weekly ?? 0
          const qMonth = snapshot.quota_used_pct.monthly ?? 0
          const elapsed = snapshot.cycle_elapsed_pct ?? 50

          // Fail closed on missing quota data: the monthly meter drives
          // posture and pace, so without it we must not route as if the
          // month were fresh. UNKNOWN enforces the $60 cap floor and tells
          // the caller to get real numbers.
          const quotaKnown = snapshot.quota_used_pct.monthly != null
          let paceDelta: number | null = null
          let posture: "HEALTHY" | "TIGHT" | "CRITICAL" | "UNKNOWN"
          if (!quotaKnown) {
            posture = "UNKNOWN"
          } else {
            paceDelta = Number((qMonth - elapsed).toFixed(1))
            if (qMonth >= 85 || qWeek >= 85 || q5h >= 80) posture = "CRITICAL"
            else if (paceDelta > 10 || qMonth >= 70 || qWeek >= 65) posture = "TIGHT"
            else posture = "HEALTHY"
          }

          const deny = (prefs.denylist ?? []).map((s) => s.toLowerCase())
          const liveModels = (snapshot.models ?? [])
            .filter(isChatModel)
            .filter((m) => m.id && !deny.some((d) => m.id.toLowerCase().includes(d)))

          // Filter by privacy policy (fail closed on free/contributor) + cap discipline
          const minCap = posture === "HEALTHY" ? 0 : 60
          const eligible = liveModels.filter((m) => {
            const freeLike = isFreeOrContributor(m)
            if (freeLike) return repoPolicy.oss_free_eligible
            const cap = getCap(m)
            if (cap !== null) return cap >= minCap
            return posture === "HEALTHY" || args.task_type === "hard_debug" || isCheapByName(m.id)
          })

          // Prefer free models on OSS repos for explore/routine (and refactor when tight)
          const preferFree =
            repoPolicy.oss_free_eligible &&
            (args.task_type === "explore" ||
              args.task_type === "routine" ||
              (args.task_type === "refactor" && posture !== "HEALTHY"))

          const preferredOrder = prefs.roles[args.task_type] ?? []
          const ranked = [...eligible].sort((a, b) => {
            if (preferFree) {
              const freeDiff = Number(isFreeOrContributor(b)) - Number(isFreeOrContributor(a))
              if (freeDiff !== 0) return freeDiff
            }

            const idxA = preferredOrder.findIndex((p) => a.id.toLowerCase().includes(p.toLowerCase()))
            const idxB = preferredOrder.findIndex((p) => b.id.toLowerCase().includes(p.toLowerCase()))
            if (idxA !== -1 || idxB !== -1) {
              if (idxA === -1) return 1
              if (idxB === -1) return -1
              return idxA - idxB
            }

            if (args.task_type === "explore" || args.task_type === "routine") {
              const cheapDiff = Number(isCheapByName(b.id)) - Number(isCheapByName(a.id))
              if (cheapDiff !== 0) return cheapDiff
            }
            return (getCap(b) ?? 0) - (getCap(a) ?? 0)
          })

          const known = new Set((prefs.known_models ?? []).map((k) => k.toLowerCase()))
          const newModels = liveModels
            .map((m) => m.id)
            .filter((id) => known.size > 0 && !known.has(id.toLowerCase()))

          const agentMap: Record<TaskType, string> = {
            explore: "@explore",
            routine: "@build",
            refactor: "@build",
            hard_debug: "@escalate",
          }

          return {
            content: JSON.stringify(
              {
                updated_at: snapshot.updated_at,
                quota_source: snapshot.quota_source,
                posture,
                pace_delta_pct: paceDelta,
                quota_known: {
                  five_hour: snapshot.quota_used_pct.five_hour != null,
                  weekly: snapshot.quota_used_pct.weekly != null,
                  monthly: quotaKnown,
                },
                ...(posture === "UNKNOWN"
                  ? {
                      action:
                        "Quota unknown — do NOT assume HEALTHY. Get the 5h/weekly/monthly percentages from the Console (Go subscription page) and run fetch-go-budget.sh with --5h/--weekly/--monthly, or verify the key can read https://opencode.ai/inference/go/v1/usage. Until then only $60+ cap tiers and OSS-eligible free models are recommended.",
                    }
                  : {}),
                quota_used_pct: snapshot.quota_used_pct,
                cycle_elapsed_pct: elapsed,
                repo_policy: repoPolicy,
                recommendation: {
                  agent: agentMap[args.task_type],
                  top_picks: ranked.slice(0, 3).map((m) => ({
                    id: m.id,
                    cap: isFreeOrContributor(m) ? "free" : (getCap(m) ?? "unknown"),
                    trains_on_data: m.go?.training === true,
                  })),
                  min_cap_enforced: minCap,
                },
                lineup_drift: {
                  new_models_detected: newModels,
                  action:
                    newModels.length > 0
                      ? "New models appeared in Go — review and update model-preferences.json"
                      : "none",
                },
              },
              null,
              2,
            ),
          }
        },
      })
    })
  },
})
