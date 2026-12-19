import { type AuditEntry, type DecisionSource } from './audit.js';
import { type PermGateConfig, type PermissiveStrategies, type RulesConfig } from './config.js';
import type { ClassifierConfig } from './classifier.js';
import { EventLog } from './events.js';
import { RiskLearning } from './learning.js';
import { type RiskRequest, type RiskVerdict } from './risk.js';
import { type AskContext } from './ask-context.js';
import { type HostLlmLike, type HostModelSelection } from './host-llm.js';
import { type CompiledRuleEntry, type CompiledRuleset, type RuleAction } from './rule.js';
import type { NetworkTarget } from './network.js';
import { type SessionEventLike } from './preset.js';
import { type UnattendedMode } from './unattended.js';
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
    kind: 'deny' | 'ask';
    reason: string;
    displayReason?: {
        readonly en: string;
        readonly [locale: string]: string;
    };
}
/** The sandbox hook's verdict for one allowed shell call (appcontainer seam). */
export type SandboxRewriteOutcome = {
    readonly kind: 'wrap';
    readonly command: string;
} | {
    readonly kind: 'deny';
    readonly reason: string;
};
/**
 * The P2 rule chain's own verdict for one call, as reported by
 * {@link PermGateRuntime.explainRules}. Distinct from the gate's effective
 * verdict: a P0 hard-deny or a preset deny-keyword fires *before* this layer and
 * never leaves a rule index behind, so a differing pair is information rather
 * than a contradiction.
 */
export interface RuleExplanation {
    readonly action: RuleAction;
    readonly reason: string;
    readonly ruleIndex: number | undefined;
    readonly rule: CompiledRuleEntry | undefined;
    readonly defaultAction: RuleAction;
}
/**
 * The pure policy outcome for one call, as reported by
 * {@link PermGateRuntime.explainCall}. Same chain as the host-facing decision,
 * minus every side effect and minus the session-state layers.
 */
export interface CallExplanation {
    readonly action: RuleAction;
    readonly reason: string;
    readonly source: DecisionSource | 'deny-keyword' | 'cleanup-safe';
    readonly ruleIndex?: number;
}
export interface ToolExecutionLike {
    readonly name: string;
    readonly arguments: Record<string, unknown>;
    readonly commandText?: string;
    readonly cwd?: string;
    readonly sessionId?: string;
    readonly parentAuthorized?: boolean;
    readonly signal?: AbortSignal;
    /** Host-minted execution id; the correlation key for an ask's terminal answer. */
    readonly callId?: string;
    /**
     * The host agent face. DSH carries the session here — `exec.sessionId` and
     * `exec.cwd` are usually absent — so the session id and workspace cwd must be
     * read from `agent.session.id` / `agent.session.header.cwd`.
     */
    readonly agent?: {
        /** The agent's own session id (DSH ≥ 0.1.2 exposes it beside `session`). */
        readonly sessionId?: string;
        readonly session?: {
            readonly id?: string;
            readonly header?: {
                readonly cwd?: string;
            };
            /**
             * The durable event log, behind whichever accessor this DSH line ships:
             * a plain `events` array (0.1.1), or the `snapshotEvents()` / `ownEvents()`
             * readers 0.1.2 replaced it with. See {@link sessionEventsOf}.
             */
            readonly events?: readonly SessionEventLike[];
            readonly snapshotEvents?: () => readonly SessionEventLike[];
            readonly ownEvents?: () => readonly SessionEventLike[];
        };
    };
}
/**
 * The face of a `tools/result` payload this plugin inspects: a human rejection
 * surfaces as `isError` plus the approval seam's reason message (see findings E3).
 */
export interface ToolResultLike {
    readonly isError?: boolean;
    readonly error?: {
        readonly message?: string;
    };
}
/**
 * One ask awaiting the human's answer. The event context is snapshotted when
 * the ask is recorded, because the `approval/request` observer has no execution
 * object of its own — the terminal event must still carry the right session and
 * file chips.
 */
interface PendingAsk {
    readonly reason: string;
    readonly tool: string;
    readonly sessionId: string;
    readonly files: readonly string[];
    readonly baseDir?: string;
    /** Snapshot file key: used to load pre-change snapshots for review. */
    readonly snapshotId: number;
    /** Set when this ask also registered a learning candidate (drives the progress chip). */
    readonly learningKey?: string;
    /**
     * The card the human was shown, kept so the terminal event can carry it.
     * Without this the approval list shows only the audit `reason` and a past
     * decision cannot be read back — the popup's explanation existed for seconds
     * and then vanished.
     */
    readonly humanBrief?: string;
    readonly humanCommand?: string;
    readonly doubtKinds?: readonly string[];
}
export interface PermGateRuntimeOptions extends PermGateConfig {
    /**
     * Live read of the root `defaultAction`. The host hands `.volatile()` fields to
     * `apply` as refs, so the value spread into these options may be a ref object —
     * read through this hook at (re)compile time instead, and let
     * `coerceRuleAction` refuse anything that is not a literal action (issue #6).
     */
    readonly readDefaultAction?: () => unknown;
    /** Workspace root for chain resolution. Defaults to process.cwd(). */
    readonly cwd?: string;
    readonly onRulesChanged?: (ruleset: CompiledRuleset) => void;
    readonly now?: () => number;
    /**
     * Test/direct-use injection replacing the HTTP risk grader. Return
     * `unresolved` (or omit this hook) to stay on the human seam — fail-closed.
     */
    readonly riskHook?: (req: RiskRequest) => Promise<RiskVerdict>;
    /** Optional live source of the Permissive tier (e.g. a DSH settings namespace). */
    readonly readPermissive?: () => PermissiveState;
    /** Optional live source of the YOLO tier switch (never human-confirm; block-on-danger). */
    readonly readYolo?: () => boolean;
    /**
     * Optional live source of the YOLO workspace exemption: stop treating "the target could
     * not be pinned down" as a danger signal. Only `permissive-yolo` reads it, and only a
     * *location*-kind opacity qualifies — invisible content, deletes and remote writes never do.
     */
    readonly readYoloWorkspaceExempt?: () => boolean;
    /**
     * Optional live source of the degraded-review switch: with no reviewer able to grade
     * an ask, decide on the deterministic nets instead of parking it on a human.
     */
    readonly readRulesFallback?: () => boolean;
    /**
     * Optional live sources of the two `safenet` switches. Each says whether that
     * implementation exists at all, and each owns exactly one preset (`permissive-mech` for
     * pass, `permissive-snet` for ask), so flipping one cannot change another tier.
     */
    readonly readSafenetPass?: () => boolean;
    readonly readSafenetAsk?: () => boolean;
    /**
     * Live read of the `allowProtectedBranchPush` opt-out (volatile setting, default false
     * keeps the P0 protected-branch floor). When true the floor steps aside AND the three
     * flat push keywords in the deny-keyword blacklist are exempted — the keyword layer runs
     * before every ask, so leaving them armed would make the switch a silent no-op. Nothing
     * else widens: wipes, redirects, credentials and the rest of the floor stay armed, and
     * the seeded `git.push-force` rule still asks a person.
     */
    readonly readAllowProtectedBranchPush?: () => boolean;
    /**
     * Live read of `credWriteExemptFamilies` — the readwrite rung of the credential-family
     * ladder. Consulted ONLY by the engine's credential-store write clause; already filtered
     * to the family roster by the wiring.
     */
    readonly readCredWriteExemptFamilies?: () => readonly string[];
    /**
     * Optional live source of the script-review switch: attach the body of every script a
     * call runs to the review, so the grader and the human judge code, not a filename.
     * Defaults to on (`config.scriptReview`).
     */
    readonly readScriptReview?: () => boolean;
    /** Optional live source of the per-argument char ceiling the grader payload is redacted with (issue #12). */
    readonly readGraderArgMaxChars?: () => number;
    /** Optional live source of the llmAssist receiver setup (endpoint/model/secret/timeout). */
    readonly readClassifyConfig?: () => ClassifierConfig;
    /**
     * Optional live source of the host-review reasoning effort. Undefined/empty
     * omits the field entirely — see {@link hostEffort} (issue #8).
     */
    readonly readClassifyEffort?: () => string | undefined;
    /**
     * Optional live receiver source: `'custom'` (an OpenAI-compatible endpoint,
     * default) or `'host'` (the DSH host `llm` service — the model-group setup
     * the user already configured, via {@link hostLlm}).
     */
    readonly readClassifySource?: () => 'custom' | 'host';
    /** The host `llm` service (typed minimally); `undefined` disables the host receiver. */
    readonly hostLlm?: HostLlmLike;
    /**
     * Live model-group selection for the host receiver (e.g. DSH's
     * agentDefaultModel.currentSelection, possibly overridden from settings).
     */
    readonly readHostModel?: () => HostModelSelection | undefined;
    /**
     * Optional live source of the verdict-learning state. When unset, the static
     * `riskLearning` / `riskThreshold` options apply.
     */
    readonly readRiskLearning?: () => RiskLearningState;
    /**
     * Optional live switch for learning sedimentation (default on while verdict
     * learning is enabled): a threshold-reached key's confirmed fingerprint
     * becomes a deterministic auto-allow — no LLM round-trip, and it survives
     * the llmAssist switch because the human confirmations already happened.
     */
    readonly readRiskSediment?: () => boolean;
    /**
     * Optional live source of the deny-keyword blacklist. `undefined` or an
     * empty array applies the preset `DEFAULT_DENY_KEYWORDS` (the blacklist is
     * protective and never silently off); a non-empty array replaces the preset.
     */
    readonly readDenyKeywords?: () => readonly string[] | undefined;
    /**
     * Optional live source of the **appended** deny keywords. Unlike `readDenyKeywords`,
     * which replaces the preset, this extends whatever list is live — the way to protect a
     * long-tail secret without copying fifty preset entries into a profile.
     */
    readonly readDenyKeywordsExtra?: () => readonly string[] | undefined;
    /**
     * Optional live source of the tool names exempted from the deny-keyword layer ONLY
     * (issue #11). `undefined` from the reader (or an absent reader) applies the preset
     * `DEFAULT_DENY_KEYWORD_EXEMPT_TOOLS`; an explicit empty array disables every
     * exemption. Listing a tool never auto-allows it — P0, the credential pre-screen and
     * the rule chain still run against it.
     */
    readonly readDenyKeywordExemptTools?: () => readonly string[] | undefined;
    /**
     * Optional live source of the user-declared credential paths, consulted by P0's read
     * and mutation checks (see `config.credentialPaths`).
     */
    readonly readCredentialPaths?: () => readonly string[] | undefined;
    /**
     * Optional live source of the argument keys treated as document bodies / as operations,
     * on top of the built-in lists (`extraContentArgKeys`, `extraOperationArgKeys`).
     */
    readonly readExtraContentArgKeys?: () => readonly string[] | undefined;
    readonly readExtraOperationArgKeys?: () => readonly string[] | undefined;
    /**
     * Optional live source of the session's effective approval policy (`'ask'` /
     * `'never'`), normally `approval.effectivePolicy(agent.session)`. Under
     * `'never'` the DSH approval seam rejects every request before any answerer
     * runs, so an ask the gate cannot answer degrades to passthrough instead of
     * becoming a denial that reads as "the user rejected tool ...".
     */
    readonly readApprovalPolicy?: (exec: ToolExecutionLike) => string | undefined;
    /** Persistence path for verdict learning; `undefined` keeps it in memory. */
    readonly learningFile?: string;
    /**
     * Learning scope; a live getter so the setting takes effect without a restart.
     * `global` (default) keeps the historical cross-session behaviour, `session`
     * isolates the store so one session cannot farm a rule for the others.
     */
    readonly readLearningScope?: () => 'global' | 'session';
    /** The session the runtime acts for (used by `session` scope). */
    readonly sessionId?: string | (() => string | undefined);
    /** Persistence path for the decision-event feed; `undefined` disables it. */
    readonly eventsFile?: string;
    /**
     * Directory for per-event pre-change file snapshots; `undefined` disables the
     * review page's diff/revert data plane (events are still recorded).
     */
    readonly snapshotsDir?: string;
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
    readonly requestApproval?: (req: NetworkApprovalRequest) => Promise<ApprovalOutcomeLike>;
    /**
     * How long one approved network target stays approved for the session (ms).
     * A single shell command routinely opens many connections to the same host;
     * without this the human would be prompted once per connection.
     * Default 30 minutes.
     */
    readonly networkGrantTtlMs?: number;
    /**
     * Live settings-sourced rules document (the `dsh-perm-gate-rules` namespace),
     * read on every (re)compile. When it carries a real configuration — entries or
     * a non-default `defaultAction` — it takes precedence over `rulesFile` and the
     * rule chain (settings first, file fallback); `undefined` means "namespace
     * still at bare defaults", and the file paths run unchanged.
     */
    readonly readRulesDocument?: () => RulesConfig | undefined;
    /**
     * Settings-backed allowlist writer. When wired (the settings service is
     * available), {@link approveAllowEverywhere} / {@link setAllowlist} go through
     * it instead of rewriting the rules file; a falsy verdict (no scope, rejected
     * write) falls back to the file path.
     */
    readonly allowlistWriter?: {
        readonly append: (pattern: string, reason: string) => boolean;
        readonly replace: (patterns: readonly string[], reason: string) => boolean;
    };
}
export type CallDecision = 'allow' | 'deny' | 'ask';
/** The effective Permissive tier state read per tool call. */
export interface PermissiveState {
    readonly enabled: boolean;
    readonly strategies: PermissiveStrategies;
}
/** The effective verdict-learning state read per decision. */
export interface RiskLearningState {
    readonly enabled: boolean;
    readonly threshold: number;
}
/** The minimal approval-request face the answering gate inspects. */
export interface ApprovalRequestLike {
    readonly toolName?: string;
    readonly callId?: string;
    readonly reason?: string;
}
/** A closed approval outcome, structurally the DSH seam's `ApprovalOutcome`. */
export type ApprovalOutcomeLike = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable';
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
    readonly agent: unknown;
    /** The tool whose subprocess opened the connection. */
    readonly toolName: string;
    /** The exact tool call, when the host gave one — lets the UI attach the prompt. */
    readonly callId?: string;
    readonly reason: string;
    /** Presentation-only text, keyed by locale (`en` required). */
    readonly displayReason?: {
        readonly en: string;
        readonly [locale: string]: string;
    };
    readonly signal?: AbortSignal;
}
/** The attribution the proxy layer receives for one connection. */
export interface ShellAttribution {
    readonly tool: string;
    readonly callId?: string;
    /** The host agent, needed to route an approval request. */
    readonly agent?: unknown;
    readonly sessionId: string;
    readonly signal?: AbortSignal;
}
export declare class PermGateRuntime {
    private readonly options;
    private ruleset;
    private readonly grants;
    /** 只读授权清单（TUI `/gate grants`）：工具名 / 到期时间 / 剩余次数。 */
    listGrants(): Array<{
        tool: string;
        expiresAt: number;
        remaining: number;
    }>;
    private readonly artifacts;
    private readonly audit;
    private readonly cache;
    private readonly permissiveEnabled;
    private readonly strategies;
    /** Presets in which this gate is active at all; outside them it stands down. */
    private readonly gatePresets;
    /** Extra tool names the user classified as safe (config `autoAllowTools`). */
    private readonly autoAllowExtra;
    /** In-flight shell executions, for proxy-layer network attribution. */
    private readonly inFlightShells;
    /** Stable key per execution object (the host call id is not always present). */
    private readonly shellKeys;
    private shellSeq;
    /** Session-scoped network grants: grantKey -> expiry epoch ms. */
    private readonly networkGrants;
    private readonly networkGrantTtlMs;
    /**
     * Cache of the permission-preset fold. The key is the log's length plus the
     * identity of its LAST event: a session's log only appends, so "same length
     * and same last event" means the last `permission/preset` event is unchanged.
     * Identity of the tail — not of the array — is the key because DSH 0.1.2's
     * `snapshotEvents()` answers every read with a fresh array over the same
     * frozen events, which would otherwise re-fold on every tool call.
     */
    private presetCache;
    /**
     * Last stand-down announced per session (sessionId → the out-of-scope preset
     * name, `''` when the session records none). Bounded by the session count and
     * only read on the stand-down path — the in-scope path never touches it.
     */
    private readonly standDownAnnounced;
    private readonly learning;
    private readonly events?;
    /** Learning candidates awaiting human approval + execution (call fingerprint → candidate). */
    private readonly pending;
    /**
     * Asks awaiting the human's terminal answer, keyed by {@link askKey}. Both the
     * approval observer (primary) and `tools/result` (fallback) settle an entry by
     * deleting it — "delete on settle" is the whole de-duplication rule, so a
     * missing `callId` or an untriggered observer can never lose a record.
     */
    private readonly pendingAsks;
    /**
     * Calls the gate positively allowed, keyed by the host execution id. An approval
     * raised from *inside* such a call (the sandbox escalation) is answered here
     * instead of prompting the human — see {@link answerEscalation}.
     */
    private readonly cleared;
    constructor(options?: PermGateRuntimeOptions);
    /** The session the in-flight learning operation acts for (see withLearningSession). */
    private learningSession;
    /**
     * Run one learning operation as the session that owns `exec`. `session`
     * scope keys every confirmation by this identity, so it must be set at the
     * call, not at construction; the finally-clause keeps a stale identity from
     * leaking into an unrelated session's decision.
     */
    private withLearningSession;
    private compileInline;
    /**
     * The root default action, read live (the config field is volatile) and
     * validated. An unrecognised value — most often a `.volatile()` ref that
     * reached the options un-unwrapped — fails **closed** to `ask`: previously it
     * became the ruleset default verbatim, both the deny and ask branches missed
     * it, and every unmatched call was allowed without review (issue #6).
     */
    private effectiveDefaultAction;
    /** Reload rules from disk (HMR); on failure keeps the previous rules. */
    reload(): boolean;
    get auditEntries(): readonly AuditEntry[];
    grantCount(): number;
    get defaultAction(): string;
    ruleCount(): number;
    /** Whether the independent Permissive tier is active (single front switch). */
    get permissive(): boolean;
    /** Backend approval strategy booleans active when Permissive is on. */
    get permissiveStrategies(): Readonly<PermissiveStrategies>;
    artifactCount(): number;
    /** The decision-event feed (undefined when event recording is disabled). */
    get eventLog(): EventLog | undefined;
    /** The snapshot directory backing diff/revert (undefined when disabled). */
    get snapshotDir(): string | undefined;
    /** Learning candidates currently awaiting settlement (diagnostics/tests). */
    pendingCount(): number;
    /** Deep read-only view of the learning state (diagnostics/tests). */
    learningSnapshot(): ReturnType<RiskLearning['snapshot']>;
    private ctxFor;
    /**
     * Register a shell execution as in-flight so a proxy-layer block made by its
     * child process can be attributed back to the session — and therefore ride
     * the interactive approval seam. Called when the gate lets a shell call run;
     * {@link endShellExecution} removes it.
     */
    beginShellExecution(exec: ToolExecutionLike): void;
    /** Remove a shell execution from the in-flight table (its tool call settled). */
    endShellExecution(exec: ToolExecutionLike): void;
    /** Drop every in-flight entry (dispose / session teardown). */
    clearShellExecutions(): void;
    /**
     * The newest live in-flight shell execution, for proxy-layer attribution.
     * Stale entries (a shell that never reported a result) are expired here so a
     * long-dead call can never authorize a later connection.
     */
    currentAttribution(): ShellAttribution | undefined;
    /** A stable per-execution key: the host call id, else an object-keyed fallback. */
    private shellKeyOf;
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
    askNetwork(target: NetworkTarget, reason: string, timeoutMs: number): Promise<'allow' | 'deny'>;
    /** Record one network escalation outcome in the audit mirror + event feed. */
    private auditNetworkAsk;
    /** The compiled ruleset (read-only view for network module). */
    get compiledRuleset(): CompiledRuleset;
    /**
     * The sandbox hook installed by the plugin: gate-aware, fail-closed rewrite
     * of an allowed shell call. Undefined → the feature is off entirely.
     */
    private sandboxHook;
    /** Install/clear the sandbox rewrite hook (plugin wiring). */
    setSandboxHook(hook: ((exec: ToolExecutionLike) => Promise<SandboxRewriteOutcome | undefined>) | undefined): void;
    /**
     * Gate-aware sandbox rewrite for the pre-execute waterfall's allow path.
     * Mirrors {@link decideExecution}'s stand-down: outside the gate's presets
     * the sandbox must not silently confine either — same scope, same fence.
     * Returns undefined when not applicable.
     */
    sandboxRewrite(exec: ToolExecutionLike): Promise<SandboxRewriteOutcome | undefined>;
    private liveRiskLearning;
    private liveRiskSediment;
    private liveClassifySource;
    /** The host model-group selection, or undefined when unusable. */
    private hostModel;
    /**
     * Reasoning effort for host reviews. `undefined` **omits** the field so the host
     * model configuration decides; the old hardcoded `'off'` was rejected by host
     * validation for models whose advertised efforts exclude it (issue #8).
     */
    private hostEffort;
    private livePermissive;
    /** Whether YOLO mode is live (never human-confirm). */
    isYolo(): boolean;
    /**
     * Whether the YOLO tier should stop blocking on "target unpinnable" alone.
     * Default false: 5.4.3 behaviour, one switch away.
     */
    private liveYoloWorkspaceExempt;
    /**
     * The one narrowing the exemption is allowed to make: the call is ordinary and visible,
     * only its *location* was unpinnable, and everything it names is inside the workspace.
     * Delete, remote write, invisible content, P0/irreversible and unlearnable acts are all
     * refused here — this method can only *skip* the opaque signal, never clear a danger.
     */
    private yoloExemptsLocation;
    /** Whether degraded review is live (no reviewer ⇒ rule-only gate). */
    isRulesFallback(): boolean;
    /** Whether script-body review is live (default on). */
    isScriptReview(): boolean;
    /**
     * Per-argument character ceiling the grader payload is redacted with (issue #12).
     * A long read-only command used to fold to a hash marker at the old 200-char
     * default; the live setting raises it, and anything invalid/unset falls back to
     * the module default rather than letting a bad value loosen the bound.
     */
    private graderArgMaxChars;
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
    private scriptReviewFor;
    /**
     * Whether a risk grader is reachable: an injected hook, the host `llm` service in
     * host mode, or a configured custom endpoint. When false, YOLO decides purely on the
     * deterministic danger signal (fail-open for a non-dangerous ask).
     */
    private classifierUsable;
    /**
     * The session's selected permission preset, folded from its event log. The
     * fold is cached on the log's length plus the identity of its last event: a
     * session's log only appends, so an unchanged tail means the last
     * `permission/preset` event is unchanged too. Tail identity — rather than the
     * array's — is the key because DSH 0.1.2's snapshot accessor returns a fresh
     * array over the same frozen events on every read.
     */
    private presetOf;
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
    private gateActive;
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
    private announceStandDown;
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
    private askAnswerable;
    /** Effective deny-keyword blacklist: the live namespace override or the preset.
     * An empty override is treated as "no meaningful override" (the blacklist is
     * protective and stays on); schemastery materializes unset arrays as `[]`. */
    private liveDenyKeywords;
    /**
     * The push-floor opt-out, read live so the settings toggle lands on the next call.
     * `PUSH_FLOOR_KEYWORDS` are the flat blacklist entries that encode the same intent as
     * the P0 protected-branch floor; the opt-out exempts exactly these, nothing more.
     */
    private liveAllowProtectedBranchPush;
    /**
     * The tool names skipped by the deny-keyword layer ONLY (issue #11). Read live so a
     * settings-card edit lands on the next call. `undefined` from the reader (or an absent
     * reader) falls back to the preset; an explicit empty array means "exempt nothing" and
     * restores the scan-everything behaviour.
     */
    private liveDenyKeywordExemptTools;
    private effectiveDenyKeywords;
    /** The user-declared credential paths, as configured (may be empty). */
    private liveCredentialPaths;
    /**
     * The configured additions to the two argument-key sets, or `undefined` when nothing was
     * configured so `scan-text` keeps its built-in pair without rebuilding anything.
     *
     * Read per call: both settings are volatile, and a scan rule that only applies after a
     * reload is a scan rule nobody can reason about while debugging a false positive.
     */
    private liveScanKeys;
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
    private denyKeywordHit;
    /**
     * Record one decision event on the feed. `verdict` labels the decision path
     * for the history view; `files` (defaulted from the call itself) drives the
     * snapshot/diff/revert chain, and `baseDir` resolves relative paths.
     */
    private recordEvent;
    /** The correlation key of one ask: its call id, or a canonical call fingerprint. */
    private askKey;
    /** Remember one ask so either settlement channel can record its terminal answer. */
    private trackAsk;
    /** Drop one tracked ask without recording it (the call never needed a human). */
    private untrackAsk;
    /**
     * Record that a pending ask was evicted by capacity, so "the popup never came
     * back" is diagnosable instead of silent. Audited rather than fed to the event
     * feed: no new event `kind` is introduced, so nothing can be mis-rendered as an
     * allow by `presentation()`'s default branch.
     */
    private recordAskEviction;
    /** Asks currently awaiting a terminal answer (diagnostics/tests). */
    pendingAskCount(): number;
    /**
     * Pending-ask capacity health: how many asks are in flight, the cap, and how
     * many have been evicted. Surfaces the case where the gate asks more than it can
     * track, which otherwise looks identical to a lost approval.
     */
    pendingAskStats(): {
        size: number;
        cap: number;
        evictions: number;
        lastEviction?: {
            key: string;
            tool: string;
            reason: string;
        };
    };
    private askEvictions;
    private lastAskEviction;
    /**
     * Remember that the gate positively allowed one call, so an approval raised from
     * inside that same call can be answered from this verdict.
     *
     * Only real allow decisions reach here: a `gateActive` stand-down returns before
     * any decision, and the `approval: never` passthrough is a degradation rather
     * than an approval, so neither may widen the call's privilege.
     */
    private clearCall;
    /** Drop one clearance (the call settled; nothing more can be asked from it). */
    private forgetCleared;
    /** Clearances retained right now (diagnostics/tests). */
    clearedCallCount(): number;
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
    answerEscalation(req: ApprovalRequestLike | null | undefined): ApprovalOutcomeLike | undefined;
    /** Get one pending ask by its key (diagnostics/tests only). */
    getPendingAsk(key: string): PendingAsk | undefined;
    /**
     * Decide one tool call. Returns a decision to veto (`deny`/`ask`) or
     * undefined to delegate via `next()` (allow / passthrough). Always records an
     * audit entry and a decision event. Grant consumption happens inside
     * {@link decide}; a call that targets a different fingerprint than any minted
     * grant no-ops. An `ask` verdict may afterwards be refined by
     * {@link refineAsk} (LLM risk grading + verdict learning) before it reaches
     * the human seam.
     */
    decideExecution(exec: ToolExecutionLike): PreToolDecisionLike | undefined;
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
    explainCall(exec: ToolExecutionLike): CallExplanation;
    /**
     * P0 hard-deny → P1 session grant → P2 rules → P4 ask, as a value. Shared by
     * the host-facing decision and {@link explainCall} so the two cannot drift.
     */
    private rawPolicy;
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
    explainRules(exec: ToolExecutionLike): RuleExplanation;
    /**
     * Apply the Permissive tier to a raw decision. Hard-deny and minted-grant
     * outcomes are never touched (fail-closed). `alwaysConfirm` escalates a
     * rule-allow to `ask` — which the caller may then refine via
     * {@link refineAsk}. `trustAutoAllow` is the baseline middle-tier auto-allow
     * and needs no modulation here; llmAssist refinement lives in
     * {@link refineAsk} because it is asynchronous.
     */
    private applyPermissive;
    /**
     * Refine an `ask` decision with the configured LLM risk grader
     * (`llmAssist` strategy). Returns `undefined` to allow (delegate via
     * `next()`), or the decision to keep vetoing with. Every uncertainty path —
     * strategy off, no classifier setup, transport failure, off-protocol output —
     * keeps the original ask (fail-closed). Only a `neutral` risk under an
     * enabled learning store registers a pending candidate; its confirmation is
     * settled by {@link settleExecution} when the call actually executes.
     */
    refineAsk(exec: ToolExecutionLike, decision: PreToolDecisionLike): Promise<PreToolDecisionLike | undefined>;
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
    resolveYolo(exec: ToolExecutionLike, decision: PreToolDecisionLike): Promise<PreToolDecisionLike | undefined>;
    /**
     * The review model's pass over one ask, shared by every tier that lets a model
     * speak for the human. `answered: false` means no reviewer is configured or it was
     * unreachable — what that *means* is the one thing the tiers disagree about, so the
     * caller decides (YOLO falls back to the mechanical conclusion, the human tiers keep
     * the popup, the mechanical tier never gets here).
     */
    private modelJudge;
    /**
     * Which implementation, if any, owns this call's permission preset.
     *
     * One preset, one switch: `permissive-mech` is the mechanical takeover of asks,
     * `permissive-snet` the model-free ask, `permissive-yolo` the model-backed human-free
     * tier. Any other preset — including one whose switch is off — returns `null` and runs the
     * ordinary flow, because a tier with no implementation behind it must not start behaving
     * like some other tier.
     */
    unattendedModeOf(exec: ToolExecutionLike): UnattendedMode | null;
    /** The mechanical human-free tier for this call (`permissive-mech`, switch on). */
    isSafetyNet(exec: ToolExecutionLike): boolean;
    /**
     * The model-free ask tier for this call (`permissive-snet`, switch on): the mechanical
     * screen still runs and its doubts ride along with the ask, but no grader is consulted
     * and the decision stays with a person.
     */
    isSafetyNetAsk(exec: ToolExecutionLike): boolean;
    /**
     * One frozen view of a call for the human-free tiers: the same context the popup
     * would have shown (script bodies included), plus the salted digest fields the
     * grader path expects.
     */
    private unattendedContextFor;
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
    private mechanicalJudge;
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
    resolveSafetyNet(exec: ToolExecutionLike, decision: PreToolDecisionLike): PreToolDecisionLike | undefined;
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
    resolveRulesDegrade(exec: ToolExecutionLike, decision: PreToolDecisionLike, ctx?: AskContext): PreToolDecisionLike | undefined;
    /**
     * One frozen view of a call, built the same way for every ask path so the
     * popup cannot disagree with what the grader was shown.
     */
    private contextFor;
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
    private askDecision;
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
    settleAskOutcome(callId: string, outcome: string): boolean;
    /**
     * Settle after the call finished (`tools/result`): the fallback channel for an
     * ask whose approval never surfaced to the observer (no approval service, a
     * missing `callId`, or an earlier listener short-circuiting the waterfall).
     * Also settles a pending learning candidate: a result for one means the human
     * approved it and it actually executed — one confirmation.
     */
    settleExecution(exec: ToolExecutionLike, result?: ToolResultLike): void;
    /**
     * Promote a pending learning candidate to a session-level grant: the same
     * operation auto-passes for the rest of the session (bounded by TTL and
     * max-uses) without waiting for human confirmations. This is the "one-click
     * allow in session" shortcut the settings card can expose.
     *
     * @returns `true` when a pending candidate was promoted.
     */
    approveSessionGrant(exec: ToolExecutionLike): boolean;
    /** Classify one `tools/result` payload into the ask's terminal outcome. */
    private settleAskFromResult;
    /**
     * Write one terminal event from the ask's snapshotted context. The observer
     * has no execution object of its own, so everything here comes from what
     * {@link trackAsk} captured when the ask was recorded.
     */
    private recordAskOutcome;
    /** The live confirmation threshold the sediment view compares counts against. */
    learningThreshold(): number;
    /** Terminate one key's learning, or drop a single sedimented sample. */
    learningReset(key: string, fp?: string): void;
    /**
     * One minimal completion through the currently configured receiver (host
     * model group or custom endpoint) with latency — the settings card's
     * "health test". Never throws; failures come back as `ok: false` + detail.
     */
    healthCheck(): Promise<{
        ok: boolean;
        ms: number;
        detail: string;
    }>;
    /** Mint a precise session grant bound to a canonical call fingerprint. */
    grant(exec: ToolExecutionLike, maxUses: number, ttlMs: number): void;
    /**
     * Grant "repeat this call for the current session" (the always-confirm panel's
     * first extended allow button): mint a bounded session grant for the exact
     * call so an identical re-run this session passes without asking again.
     */
    approveRepeat(exec: ToolExecutionLike, maxUses?: number, ttlMs?: number): void;
    /**
     * Grant "allow every occurrence of this command" (the always-confirm panel's
     * second extended allow button): persist the command into the rules' `allow`
     * whitelist and reload. Prefers the settings-backed writer (the namespace's
     * watch triggers the reload once the write lands); falls back to the rules
     * file when no settings scope is wired. Returns the write verdict.
     */
    approveAllowEverywhere(commandWord: string, reason?: string): boolean;
    /**
     * Read-only view of the current allow-list command patterns (whitelist).
     * Reads the settings document when the namespace is configured, else the
     * rules file.
     */
    allowlist(): readonly string[];
    /**
     * Replace the whitelist with exactly the given command patterns and reload.
     * Prefers the settings-backed writer; falls back to the rules file when no
     * settings scope is wired. Returns the write verdict (false when neither
     * sink is available or the write failed).
     */
    setAllowlist(patterns: readonly string[]): boolean;
}
export {};
