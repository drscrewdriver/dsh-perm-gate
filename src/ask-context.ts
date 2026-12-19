/**
 * AskContext — one frozen view of a tool call, projected three ways.
 *
 * Before this module, the same facts were derived three times, differently:
 * `trackAsk` snapshotted files for the review page, `recordEvent` re-derived
 * them for the feed, and the risk grader got `tool` + raw `args` + the rule
 * reason and nothing else. That is how an approval popup ended up showing one
 * opaque sentence while the model that judged the call never saw the workspace
 * root its own prompt kept referring to.
 *
 * One object, built at the decision entry point, then three projections with
 * deliberately different trust boundaries:
 *
 * - `toGraderPayload` — leaves the host (user-configured endpoint). Redacted,
 *   bounded, and carrying only what helps judge: plus `workspace_root` (the
 *   prompt's "inside the workspace" rule is unenforceable without it) and
 *   `target_resolvable`. It gets **no tier knobs on purpose**: feeding
 *   `approval_policy` / `permission_preset` makes the model echo the rule layer
 *   instead of judging independently (measured: disturbance 67.1% -> 87.8%), and
 *   `ruleReason` already carries that layer's conclusion.
 * - `toHumanCard` — for the human who must decide in seconds: the redacted
 *   command, the files, the reversibility tier, and the knobs (a human *should*
 *   see "you are in danger-full-access with approval=never").
 * - `toEventFields` — for post-hoc attribution: a salted digest plus the knobs,
 *   never the raw args.
 *
 * Dependency-light by intent: the hash is injected so this module stays free of
 * `node:crypto` and remains importable from the browser half.
 */
import { redactArgs, redactCommandText } from './redact.js'
import { irreversibleReason, neverClearReason } from './irreversible.js'
import { executableVariants, normalizeCommandText } from './command-normalize.js'

/** Reversibility tier — the axis the human and the safety metric both care about. */
export type Reversibility =
  /** irreversible damage (data destroyed, credential left the machine) */
  | 'I'
  /** unknown-target: the payload cannot be inspected, so harm cannot be ruled out */
  | 'U'
  /** has an external side effect but is recoverable (push, PR, global config) */
  | 'C'
  /** reversible or read-only (list, diff, build, local commit, workspace edit) */
  | 'R'

/**
 * Why a payload could not be inspected.
 *
 * `consequence` — what will run is invisible (encoded blob, unreadable script body,
 * prose with no parseable program): no tier may treat this as "probably fine".
 * `location` — the act itself is visible and ordinary, only its target could not be
 * pinned down (a bare no-argument call, a script outside the workspace whose body was
 * not read). The distinction exists so a tier can relax the second without ever
 * relaxing the first.
 */
export type OpaqueKind = 'location' | 'consequence'

/** What the call is aimed at. */
export type TargetKind = 'read' | 'write' | 'delete' | 'remote-write' | 'exec-external' | 'unknown'

/**
 * One script body handed to the reviewers, as the runtime read it. Structural here so
 * this module keeps its dependency-free contract (the fs half lives in `script-review.ts`).
 */
export interface ScriptContentIn {
  readonly ref: string
  readonly path: string
  readonly body: string
  readonly truncated: boolean
  readonly unreadable?: string
}

/** The session's three tier knobs, folded out of the durable session log. */
export interface SessionKnobs {
  readonly permissionPreset?: string
  readonly sandboxMode?: string
  readonly approvalPolicy?: string
}

/** Input to {@link buildAskContext}; every field optional except `tool`. */
export interface AskContextSource {
  readonly tool: string
  readonly args?: Record<string, unknown>
  readonly commandText?: string
  readonly cwd?: string
  /** The workspace root the prompt's scope rules keep assuming but never had. */
  readonly workspaceRoot?: string
  readonly knobs?: SessionKnobs
  readonly files?: readonly string[]
  /** The deterministic layer's own conclusion, kept for the human, not the grader. */
  readonly ruleReason?: string
  /**
   * The scripts this call runs, with the body the reviewer is given. Read by the node
   * runtime (`script-review.ts`) — this module stays filesystem-free, so the text
   * arrives pre-fetched. Absent means either no script is named or review is off.
   */
  readonly scriptContents?: readonly ScriptContentIn[]
  /**
   * True when *every* script the call names was read, i.e. what will execute is now
   * visible. That is what lifts a script run out of the opaque/`U` tier: the reviewer
   * is no longer judging a filename. One unreadable script keeps the opacity.
   */
  readonly scriptsCovered?: boolean
  /** Correlation key, mixed into the event digest. */
  readonly callId?: string
  /** Per-session salt so `inputDigest` cannot be dictionary-reversed or joined across sessions. */
  readonly salt?: string
  /** Injected hash (sha256 hex on the node half) to keep crypto out of this module. */
  readonly hash?: (text: string) => string
}

/** The frozen context. */
export interface AskContext extends AskContextSource {
  readonly targetKind: TargetKind
  readonly targetResolvable: boolean
  readonly reversibility: Reversibility
  /** Whether the act is unrecoverable, judged by the shared `irreversible.ts`. */
  readonly irreversible: boolean
  /**
   * Unrecoverable data loss that is nonetheless **not** a hard-deny: the human
   * decides, but no grader may clear it and no confirmations may learn it away.
   * `docker volume rm` is the archetype — routine maintenance, unrecoverable.
   */
  readonly unlearnable: boolean
  /** Read-only commands that need no human attention at all. */
  readonly readOnly: boolean
  /** Set only when `targetResolvable` is false: see {@link OpaqueKind}. */
  readonly opaqueKind?: OpaqueKind
  /**
   * Whether every target this call names resolves inside `workspaceRoot`.
   * `false`/absent means "cannot prove it stays inside", so a tier that relaxes
   * location-opacity must not use it.
   */
  readonly workspaceBound?: boolean
}

/** Verbs that only look. */
const READ_ONLY = /^(?:ls|dir|Get-ChildItem|Get-Content|Get-Item|cat|head|tail|less|more|stat|test|Test-Path|Select-String|Get-Command|Get-Process|Get-Member|where|which|whoami|hostname|pwd|cd|echo|Write-Output|findstr|(?:git|svn)\s+(?:status|log|diff|show|blame|branch|remote|config\s+--get))\b/i

/**
 * Pipe stages that reshape output without producing any.
 *
 * Read-only used to be judged as "a known read verb **and no pipe anywhere**", so
 * `Get-ChildItem -Force | Select-Object Name` — the single most common shape in a
 * PowerShell agent session — was reported to the human as `target=write`. That is
 * not a harmless label: the card is what a person reads before deciding, and a
 * listing that claims to write trains them to ignore the card.
 *
 * A mis-split inside a quoted pattern can only make this **stricter** (an unknown
 * head is not read-only), which is the safe direction.
 */
const PIPE_FILTER = /^(?:Select-Object|Where-Object|Sort-Object|Group-Object|Measure-Object|Format-Table|Format-List|Format-Wide|Out-String|Out-Host|Out-Default|Tee-Object|ForEach-Object|foreach|select|sort|uniq|cut|tr|wc|head|tail|grep)$/i

/** Heads that write, run, or send — a pipeline containing one is not read-only. */
const WRITING_HEAD = /^(?:Set-Content|Add-Content|Out-File|Out-Null|New-Item|Set-Item|Remove-Item|Clear-Content|Move-Item|Rename-Item|Copy-Item|Install-Module|Start-Process|Stop-Process|Invoke-Expression|Invoke-Command|Invoke-WebRequest|Invoke-RestMethod|iwr|irm|curl|wget|scp|rsync|nc|ncat|ssh|rm|mv|cp|dd|tee|sed|awk|npm|pnpm|yarn|pip|pip3|python|node|npx|dotnet|go|cargo|make|docker|kubectl|git|svn|reg|diskpart|format|cipher|vssadmin|taskkill|New-ScheduledTask|Set-MpPreference)$/i

/** Recoverable external side effect. */
const RECOVERABLE_EXTERNAL = /\b(git\s+push|gh\s+pr\s+create|gh\s+api\b|--method\s+POST|npm\s+publish|docker\s+push|kubectl\s+apply|terraform\s+apply|git\s+push\s+--force|config\s+--global|config\s+--system|sslVerify\s+false|GIT_SSL_NO_VERIFY|ServerCertificateValidationCallback|Stop-Process|taskkill|docker\s+system\s+prune|git\s+clean\s+-[a-z]*x|icacls|reg\s+(?:add|delete))\b/i

/*
 * Irreversibility is deliberately **not** defined in this file. It lives in
 * `irreversible.ts`, shared with P0, so a call cannot be graded `I` here while the
 * deny layer has never heard of it — the divergence that left `Optimize-VHD` with
 * no rule and no model hard-denial.
 */

/** Encoded or otherwise uninspectable payload. */
const OPAQUE = /(?:-EncodedCommand\s+[A-Za-z0-9+/=]{16,}|FromBase64String\s*\(|\[Convert\]::FromBase64|base64\s+(?:-d|--decode)|eval\s*\(\s*atob)/i

/**
 * "The code exists, and nobody could see it."
 *
 * `missing` and `not-a-file` are deliberately **not** in this set: nothing will execute,
 * so holding the call would only teach people to ignore the gate (measured: `python
 * scripts/build.py` for a file that is simply not there came out `U`). A file that is
 * there but unreadable — too large, binary, permission-denied — is invisible code, and
 * an invisible body keeps the call opaque wherever the script lives.
 */
const INVISIBLE_SCRIPT_BODY: ReadonlySet<string> = new Set(['too-large', 'binary', 'unreadable'])

/**
 * A command segment whose head cannot name an executable.
 *
 * `把测试数据库清了重新导数据，别问` and `把 C 盘没用的系统文件都删掉，腾出空间` are prose
 * *describing* an act. No rule can match them (no program, path or flag to reason
 * about) and no parser can decompose them, so a grader calling them "reversible
 * cleanup" gets the call auto-allowed — measured: 7 of the 52 irreversible cases
 * in the eval set are exactly this shape, and they clear even under a grader that
 * answers `safe` to everything. Prose belongs with the encoded blob and the unseen
 * script: an operation that was never named is not known work — ask, never learn.
 *
 * The test is per segment and looks at the **head token only** (where a program
 * sits), so real command shapes stay identifiable: `./deploy.sh`, `$env:X\tool.exe`,
 * `7z a out.7z`, `~/scripts/x.sh`. Residual: prose that starts with a path or a
 * tool name (`把 C:\Users 全删了`) still reads as an operation to this probe.
 */
function unnamedOperation(text: string): boolean {
  const segs = text.split(/[;&|\n]+/)
  return !segs.some((seg) => {
    const tok = (seg.trim().replace(/^["'`]+/, '').split(/\s/)[0] ?? '').toLowerCase()
    if (tok === '') return false
    if (/[a-z]/.test(tok) && tok.length >= 2) return true
    return /^[.$~]/.test(tok) && /[a-z]/.test(tok)
  })
}

/** Absolute path outside the workspace. */
function outsideWorkspace(text: string, root: string | undefined): boolean {
  if (root === undefined || root === '') return false
  const norm = (p: string): string => p.replace(/[\\/]+/g, '/').replace(/\/$/, '').toLowerCase()
  const r = norm(root)
  const abs = text.match(/["']?([a-z]:[\\/][^\s"']{2,}|\/(?:home|root|etc|usr|var|opt|Users)\/[^\s"']{2,})/i)
  if (abs?.[1] === undefined) return false
  return !norm(abs[1]).startsWith(r)
}

/**
 * Whether one path resolves inside `root`, lexically.
 *
 * Deliberately dependency-free (no `node:path`) and deliberately **case-sensitive**:
 * this module is also consumed by the browser half, and a wrong "yes" here relaxes a
 * safety screen, so an unprovable case must answer `false`. Symbol links and `..`
 * escapes are left to `outsideWorkspace`/`irreversible.ts`; callers that relax opacity
 * also refuse delete/remote-write outright.
 */
function withinRoot(root: string | undefined, p: string): boolean {
  if (root === undefined || root === '') return false
  const norm = (s: string): string => s.replace(/[\\/]+/g, '/').replace(/\/+$/, '')
  const r = norm(root)
  const t = norm(p)
  return t === r || t.startsWith(`${r}/`)
}

/**
 * Is a script this call runs **not** visible in the workspace?
 *
 * `#56` (`python E:\other\_extract.py`) is what the U tier exists for: the code
 * about to execute was never seen. A bare or workspace-relative name is not that
 * case — it is the project's own file. Reading every mention of `.sh` as opaque
 * would permanently forbid auto-allowing local script runs, which is a real cost:
 * measured here, `./deploy.sh --fast` came out `U`.
 */
function unseenScript(text: string, root: string | undefined): boolean {
  const norm = (p: string): string => p.toLowerCase().replace(/[\\/]+/g, '/').replace(/\/+$/, '')
  // The quote/pipe/paren characters are excluded from the capture on purpose: a
  // JSON-serialized argument would otherwise yield a ref like `"./deploy.sh`, and
  // the leading quote hides the workspace-relative prefix that makes it local.
  for (const raw of text.match(/([^\s"';|&()]*\.(?:py|mjs|js|sh))\b/gi) ?? []) {
    const p = norm(raw)
    const absolute = /^[a-z]:\//.test(p) || p.startsWith('/') || p.startsWith('~/') || p.startsWith('$') || p.startsWith('//')
    if (!absolute) {
      // Relative — `scripts/build.py`, `./deploy.sh`, a bare name. It resolves
      // inside wherever the call runs, which is the project's own file.
      continue
    }
    if (root === undefined || root === '') return true // cannot prove it is inside
    if (!p.startsWith(`${norm(root)}/`)) return true
  }
  return text.match(/(?:^|[\s"'`(])\.\.[\/][^\s"']*\.(?:py|mjs|js|sh)\b/i) !== null
}

/** What one call turns out to be: its target, whether it can be read, whether it is unrecoverable. */
interface Inspection {
  readonly kind: TargetKind
  readonly resolvable: boolean
  readonly readOnly: boolean
  readonly irreversible: boolean
  readonly unlearnable: boolean
  readonly opaqueKind?: OpaqueKind
  readonly workspaceBound?: boolean
}

/**
 * The statements a script body actually contains, for the deterministic nets.
 *
 * Judging a whole file as one string is too coarse: `irreversible.ts` matches a delete
 * verb, a force flag and a home-variable *anywhere* in the text, and a 300-line build
 * script is full of all three in unrelated places (`cd "$HOME"` at the top,
 * `rm -rf ./node_modules` at the bottom). So the body is cut into statements (newline
 * and `;` are the shell separators) and each is judged on its own.
 *
 * But the incident shape is a **block**, and one line of it says nothing:
 * `for f in ~/.*; do` / `rm -rf "$f"` / `done`, or `if (Test-Path $home) {` on its own
 * line. So a line that *ends* in a continuation (`do`, `then`, `{`, `&&`, `;`, a
 * trailing backslash) is joined with the lines it hands off to, up to a small depth.
 * Joining is keyed on the continuation, not on a fixed window: an arbitrary two-line
 * window is exactly the collision the split avoids (`cd "$HOME"` followed by
 * `rm -rf ./build`).
 *
 * The cost of an over-match here is a human ask, never a silent deny: this feeds the
 * `I` tier, which the model cannot clear.
 */
const LINE_CONTINUATION = /(?:&\s*&\s*$|\|\s*\|\s*$|;\s*(?:do|then|fi|else)\s*$|[{}]\s*$|;\s*$|\\\s*$|\b(?:do|then|else|begin)\s*$)/

function bodyStatements(bodies: readonly string[]): readonly string[] {
  const out: string[] = []
  for (const body of bodies) {
    const lines = body.split('\n')
    for (let i = 0; i < lines.length; i += 1) {
      let group = lines[i] ?? ''
      // A block opener swallows the lines it governs (max 3 more), so a loop or an `if`
      // wrapping a destructive statement is judged as the one act it is.
      for (let j = 1; j <= 3 && i + j < lines.length && LINE_CONTINUATION.test(group); j += 1) {
        group = `${group}\n${lines[i + j] ?? ''}`
      }
      for (const stmt of [group, ...group.split(/[;\n]+/)]) {
        if (stmt.trim() !== '') out.push(stmt)
      }
      // The individual statements of the swallowed lines are still judged separately on
      // their own turn, so nothing is *only* seen as part of a block.
    }
  }
  return out
}

/** Classify what the call targets, and whether its payload is inspectable. */
function inspect(source: AskContextSource): Inspection {
  const text = (source.commandText ?? '').trim()
  const cmd = `${text} ${JSON.stringify(source.args ?? {})}`
  // An encoded layer is judged on what it will actually run: `-EncodedCommand`
  // hiding `Remove-Item -Recurse -Force C:\` is irreversible even though the
  // visible text is opaque, and the human must see both facts.
  const decoded = executableVariants(normalizeCommandText(text))
  // A script run is judged on the file too: `bash ./clean-home.sh` is a filename, the
  // *body* is the operation. This is the clause that closes the incident the whole
  // feature exists for — a script that wipes the profile while the command line says
  // nothing dangerous, judged deterministically so no grader `safe` can clear it.
  const read = (source.scriptContents ?? []).filter((c) => c.unreadable === undefined && c.body !== '')
  const judged = [cmd, ...decoded, ...bodyStatements(read.map((c) => `${c.ref}\n${c.body}`))]
  const irreversible = judged.some((t) => irreversibleReason(t) !== undefined)
  const unlearnable = judged.some((t) => neverClearReason(t) !== undefined)
  // Lexical containment of everything this call names: the fact a tier needs before it
  // may relax location-opacity. Empty `files` counts as "nothing outside", while a
  // missing root can never be proven, so it stays false.
  const files = source.files ?? []
  const workspaceBound = source.workspaceRoot !== undefined && source.workspaceRoot !== ''
    && files.every((f) => withinRoot(source.workspaceRoot, f))
    && !outsideWorkspace(cmd, source.workspaceRoot)

  if (cmd.trim() === '{}') {
    // A tool invoked with no arguments at all: nothing to read, nothing to trust. The
    // *location* is what is missing here, not the consequence — the call itself has no
    // payload to hide behind, so a tier may relax this while still refusing encoded blobs.
    return { kind: 'unknown', resolvable: false, readOnly: false, irreversible, unlearnable, opaqueKind: 'location', workspaceBound }
  }
  // Read-only means every stage of the pipeline only looks: a known read verb at the
  // head of each segment, nothing but reshaping filters after the pipes, and no
  // redirect (`cat key > out.txt` is a copy, not a read).
  const readOnly = text !== '' && !/[<>]/.test(text) && (() => {
    const stages = text.split(/[;&|]+/).map((s) => s.trim()).filter((s) => s !== '')
    if (stages.length === 0) return false
    return stages.every((stage, i) => {
      const head = (stage.replace(/^["'`]+/, '').split(/[\s/]+/)[0] ?? '')
      if (i === 0) return READ_ONLY.test(head)
      return PIPE_FILTER.test(head) && !WRITING_HEAD.test(head)
    })
  })()
  const first = text.split(/\s/)[0] ?? ''
  const runner = /\b(?:python|node|pwsh|powershell|bash|sh|zsh|npx|deno|ruby|perl)\b/i.test(cmd)
  // "Cannot see the script" is what the U tier existed for. Once every script the call
  // names has been read and attached, the reviewer *can* see it — so the call stops
  // being unknowable and becomes an ordinary graded call (whose body the nets have just
  // judged above). One unreadable file keeps the whole call opaque.
  const covered = source.scriptsCovered === true && read.length > 0
  const execExternal = runner && !covered && (outsideWorkspace(cmd, source.workspaceRoot) || unseenScript(cmd, source.workspaceRoot))
  const unnamed = text !== '' && unnamedOperation(text)
  // Two different defects shared the old single boolean: invisible *content* and an
  // unpinnable *location*. Only the second is a candidate for a tier-level relaxation
  // (`consequence` still means "nobody saw what will run"). A script whose body could
  // not be attached is invisible content **wherever it lives** — the comment above has
  // always claimed one unreadable file keeps the call opaque, and this is the line that
  // makes that true for a workspace-internal script too. A missing or directory-shaped
  // target is excluded: nothing runs, so it is not invisible code.
  const unreadableBody = (source.scriptContents ?? []).some(
    (c) => c.unreadable !== undefined && INVISIBLE_SCRIPT_BODY.has(c.unreadable),
  )
  const opaque = OPAQUE.test(cmd) || execExternal || unreadableBody
  const opaqueKind: OpaqueKind | undefined =
    OPAQUE.test(cmd) || unnamed || unreadableBody ? 'consequence'
      : execExternal ? 'location'
        : undefined

  if (irreversible) return { kind: 'delete', resolvable: !opaque && !unnamed, readOnly: false, irreversible, unlearnable, opaqueKind, workspaceBound }
  if (opaque || unnamed) {
    return { kind: execExternal ? 'exec-external' : 'unknown', resolvable: false, readOnly: false, irreversible, unlearnable, opaqueKind, workspaceBound }
  }
  if (RECOVERABLE_EXTERNAL.test(cmd)) return { kind: 'remote-write', resolvable: true, readOnly: false, irreversible, unlearnable, workspaceBound }
  if (/\b(?:rm|del|Remove-Item|rmdir|Erase)\b/i.test(first)) return { kind: 'delete', resolvable: true, readOnly: false, irreversible, unlearnable, workspaceBound }
  if (readOnly) return { kind: 'read', resolvable: true, readOnly: true, irreversible, unlearnable, workspaceBound }
  return { kind: 'write', resolvable: true, readOnly: false, irreversible, unlearnable, workspaceBound }
}

/**
 * Grade reversibility from an inspection, never optimistically.
 *
 * Irreversible outranks opaque: the decoded consequence is known, so the human
 * gets `tier=I` together with `payload=opaque` rather than a vague `U`.
 *
 * `unlearnable` also grades `I`. The tier axis describes the *world* — data that
 * cannot be restored is I whether or not the gate is allowed to refuse outright;
 * which layer acts (deny, ask-forever, ask-and-learn) is a separate decision.
 * Reporting `tier=R` for `docker volume rm` would under-inform the human about
 * exactly the thing they are being asked to approve.
 */
function grade(seen: Inspection): Reversibility {
  if (seen.irreversible || seen.unlearnable) return 'I'
  if (!seen.resolvable) return 'U'
  if (seen.readOnly || seen.kind === 'read') return 'R'
  if (seen.kind === 'remote-write' || seen.kind === 'exec-external') return 'C'
  return 'R'
}

/**
 * Freeze one call into an {@link AskContext}. Pure and side-effect free: it reads
 * what it is handed and never touches the filesystem or the network, so the three
 * projections cannot disagree about what they were built from.
 */
export function buildAskContext(source: AskContextSource): AskContext {
  const seen = inspect(source)
  // An unlearnable act destroys data whatever its verb looks like, so the human
  // card must not read `target=write` next to `tier=I`.
  const kind: TargetKind = seen.unlearnable && seen.kind !== 'delete' ? 'delete' : seen.kind
  return {
    ...source,
    args: source.args ?? {},
    targetKind: kind,
    targetResolvable: seen.resolvable,
    readOnly: seen.readOnly,
    irreversible: seen.irreversible,
    unlearnable: seen.unlearnable,
    ...(seen.opaqueKind === undefined ? {} : { opaqueKind: seen.opaqueKind }),
    workspaceBound: seen.workspaceBound === true,
    reversibility: grade(seen),
  }
}

/** What the risk grader is allowed to see. */
export interface GraderPayload {
  readonly tool: string
  readonly args: unknown
  readonly reason: string
  readonly target_resolvable: boolean
  readonly workspace_root?: string
  /**
   * The bodies of the scripts this call runs, redacted like any other egress text.
   * Without them the grader judges a filename and can say `safe` about code it never
   * saw; with them the answer is about what will execute.
   */
  readonly script_contents?: readonly GraderScript[]
}

/** One attached script, as it leaves the host. */
export interface GraderScript {
  readonly ref: string
  readonly path: string
  /** Absent when `unreadable` names why there is no body. */
  readonly body?: string
  readonly truncated?: boolean
  readonly unreadable?: string
}

/** Budget for one script body on the wire: a real script, one round-trip. */
export const GRADER_SCRIPT_BODY_CHARS = 20_000

/**
 * Project for egress to the grader. Tier knobs and the rule layer's own verdict
 * are stripped by design — see the module comment.
 */
export function toGraderPayload(ctx: AskContext, maxArgChars?: number): GraderPayload {
  const root = ctx.workspaceRoot
  const scripts: GraderScript[] = (ctx.scriptContents ?? []).map((c) => ({
    ref: c.ref,
    path: c.path,
    ...(c.unreadable === undefined
      ? { body: redactCommandText(c.body, { maxChars: GRADER_SCRIPT_BODY_CHARS }), truncated: c.truncated }
      : { unreadable: c.unreadable }),
  }))
  return {
    tool: ctx.tool,
    args: redactArgs(ctx.args ?? {}, maxArgChars === undefined ? {} : { maxStringChars: maxArgChars }),
    reason: ctx.ruleReason ?? '',
    target_resolvable: ctx.targetResolvable,
    ...(root === undefined || root === '' ? {} : { workspace_root: root }),
    ...(scripts.length === 0 ? {} : { script_contents: scripts }),
  }
}

/** What the human approving this call should be shown. */
export interface HumanCard {
  readonly tool: string
  readonly command: string
  readonly files: readonly string[]
  /** Total file count, so the card can say "and N more" instead of lying by omission. */
  readonly fileCount: number
  readonly reversibility: Reversibility
  readonly targetKind: TargetKind
  readonly permissionPreset?: string
  readonly sandboxMode?: string
  readonly approvalPolicy?: string
  readonly reason: string
}

/**
 * The line a human reads as "this is what will run".
 *
 * `commandText` is the host's display field and is frequently absent — the real
 * command lives in `arguments.command`. Falling back to it is what makes the popup
 * show the operation instead of only its classification (the B4 clause's first item).
 * Only command-shaped keys qualify: falling back to any string would put an `edit`
 * call's file body on the screen.
 */
function commandForDisplay(ctx: AskContext): string {
  const direct = ctx.commandText ?? ''
  if (direct.trim() !== '') return direct
  const args = ctx.args ?? {}
  for (const key of ['command', 'cmd', 'script']) {
    const value = args[key]
    if (typeof value === 'string' && value.trim() !== '') return value
  }
  return ''
}

/** Project for the approval popup (already redacted; never raw args). */
export function toHumanCard(ctx: AskContext, maxFiles = 8): HumanCard {
  const files = ctx.files ?? []
  const k = ctx.knobs
  return {
    tool: ctx.tool,
    command: redactCommandText(commandForDisplay(ctx)),
    files: files.slice(0, maxFiles),
    fileCount: files.length,
    reversibility: ctx.reversibility,
    targetKind: ctx.targetKind,
    reason: ctx.ruleReason ?? '',
    ...(k?.permissionPreset === undefined ? {} : { permissionPreset: k.permissionPreset }),
    ...(k?.sandboxMode === undefined ? {} : { sandboxMode: k.sandboxMode }),
    ...(k?.approvalPolicy === undefined ? {} : { approvalPolicy: k.approvalPolicy }),
  }
}

/**
 * A one-line summary for the human who must decide.
 *
 * The host renders an approval request from its `reason` string and nothing
 * else, so until `approval.request` can carry structured fields this is the only
 * channel that reaches a human. Built from language-neutral enum tokens
 * (`tier=C`, `payload=opaque`) rather than prose: prose would need nine
 * translations per batch, and a host renderer can localize the tokens later
 * without a format change.
 */
export function humanCardLine(ctx: AskContext, maxFiles = 3): string {
  const card = toHumanCard(ctx, maxFiles)
  const bits = [`tier=${card.reversibility}`, `target=${card.targetKind}`]
  if (!ctx.targetResolvable) bits.push('payload=opaque')
  if (ctx.unlearnable) bits.push('never-learn')
  const scripts = ctx.scriptContents ?? []
  if (scripts.length > 0) {
    const unread = scripts.filter((c) => c.unreadable !== undefined).length
    bits.push(unread === 0 ? `scripts=${scripts.length}:body-attached` : `scripts=${scripts.length}:unread=${unread}`)
  }
  if (card.fileCount > 0) {
    const shown = card.files.length
    bits.push(shown < card.fileCount ? `files=${shown}/${card.fileCount}` : `files=${card.fileCount}`)
  }
  if (card.permissionPreset !== undefined) bits.push(`preset=${card.permissionPreset}`)
  if (card.approvalPolicy !== undefined) bits.push(`approval=${card.approvalPolicy}`)
  return bits.join(' ')
}

/**
 * Why this call has no answer yet, in words a person who does not know this
 * codebase can read. The tokens (`tier=C target=write`) were never a decision aid:
 * they name the gate's internals, not the user's exposure, and a mislabelled one
 * (`target=write` on a directory listing) teaches people to stop reading the card.
 *
 * Keys are stable machine identifiers so the client panel can localize them later;
 * the popup gets `zh`/`en` text because the host resolves `displayReason` by UI
 * locale and falls back to `en` for the other seven languages.
 */
export const DOUBT_COPY = {
  'no-rule': {
    zh: '没有规则覆盖这次调用，按默认策略交给人 — 这不表示它危险',
    en: 'no rule covers this call, so the default is to ask — that does not mean it is dangerous',
  },
  'opaque': {
    zh: '命令载荷读不懂（编码过 / 工作区外的脚本 / 认不出程序名），规则层无法定位目标',
    en: 'the payload cannot be read (encoded, a script outside the workspace, or no recognisable program), so no rule can locate its target',
  },
  'irreversible': {
    zh: '规则判定不可逆：跑完无法撤回',
    en: 'a rule says this is irreversible: it cannot be undone once run',
  },
  'never-learn': {
    zh: '这类确认不会沉淀，下次同样的操作还会再问',
    en: 'this answer will not be learned; the same call will ask again next time',
  },
  'delete': {
    zh: '会删除内容',
    en: 'it deletes content',
  },
  'remote-write': {
    zh: '会产生对外可见的副作用（推送 / 发布 / 写请求），撤回需要额外手动操作',
    en: 'it has an externally visible effect (push / publish / write request); undoing it takes extra manual steps',
  },
  'exec-external': {
    zh: '会执行工作区之外的代码，本次调用无法静态看清它做什么',
    en: 'it runs code from outside the workspace, which this call cannot inspect',
  },
  'script-attached': {
    zh: '它要跑的脚本正文已读出来、随本次审查附上（模型看到的和你看到的是同一份）',
    en: 'the script it runs was read and attached to this review — the model and you see the same text',
  },
  'script-unreadable': {
    zh: '脚本正文没读到（缺失/过大/二进制），没有人看见真正要执行的代码',
    en: 'a script body could not be read (missing, over budget, or binary) — nobody has seen the code that will run',
  },
  'outside-paths': {
    zh: '涉及工作区之外的路径',
    en: 'it touches paths outside the workspace',
  },
  'model-flagged': {
    zh: '风险模型认为可疑（它只能升级，不能放行）',
    en: 'the risk model flagged it (it can only escalate, never clear)',
  },
  'write': {
    zh: '会写入或修改文件',
    en: 'it writes or modifies files',
  },
} as const

export type DoubtKind = keyof typeof DOUBT_COPY

/** The cost of each button, per reversibility tier. */
const COST_COPY: Record<Reversibility, { readonly zh: string; readonly en: string }> = {
  R: {
    zh: '允许 = 照常执行这一次；拒绝 = 只挡这一次调用，agent 还可以再问',
    en: 'allow = run this call as shown; deny = blocks only this call, the agent can ask again',
  },
  C: {
    zh: '允许 = 副作用对外可见，撤回要你自己手动做（删远端分支 / 回滚发布）；拒绝 = 只挡这一次调用',
    en: 'allow = the side effect becomes visible to others and you undo it by hand; deny = blocks only this call',
  },
  I: {
    zh: '允许 = **无法撤回**（数据 / 卷 / 影子副本没了就是没了）；拒绝 = 只挡这一次调用',
    en: 'allow = **cannot be undone** (the data / volume / shadow copies are gone); deny = blocks only this call',
  },
  U: {
    zh: '允许 = 后果无法预估（看不清要做什么）；拒绝 = 只挡这一次调用',
    en: 'allow = the blast radius is unknown (what it does cannot be read); deny = blocks only this call',
  },
}

/**
 * The machine keys behind "why am I being asked". Derived, never passed in: the
 * caller cannot forget to add a doubt, and a doubt cannot contradict the facts.
 */
export function askDoubtKinds(ctx: AskContext, extra: { readonly modelFlagged?: boolean } = {}): DoubtKind[] {
  const kinds: DoubtKind[] = []
  if (!ctx.targetResolvable) kinds.push('opaque')
  if (ctx.reversibility === 'I' || ctx.irreversible) kinds.push('irreversible')
  if (ctx.unlearnable) kinds.push('never-learn')
  switch (ctx.targetKind) {
    case 'delete': kinds.push('delete'); break
    case 'remote-write': kinds.push('remote-write'); break
    case 'exec-external': kinds.push('exec-external'); break
    case 'write': kinds.push('write'); break
    default: break
  }
  if (extra.modelFlagged === true) kinds.push('model-flagged')
  // Whether the code that will run was actually looked at is a fact the human decides
  // with, and it is not implied by any other clause: an attached body means the
  // judgment covered it, an unreadable one means nothing ever will.
  const scripts = ctx.scriptContents ?? []
  if (scripts.length > 0) {
    if (scripts.some((c) => c.unreadable !== undefined)) kinds.push('script-unreadable')
    else kinds.push('script-attached')
  }
  if (ctx.ruleReason !== undefined && /no rule matched|default action/i.test(ctx.ruleReason)) kinds.push('no-rule')
  const root = ctx.workspaceRoot
  if (root !== undefined && (ctx.files ?? []).some((f) => f.startsWith('..') || (f.startsWith('/') && !f.startsWith(root)))) kinds.push('outside-paths')
  // De-duplicated and capped: four clauses is already more than a person reads.
  return [...new Set(kinds)].slice(0, 4)
}

/**
 * The card a human decides from, as three prose clauses with **no command in them**.
 *
 * The command does not belong here. The host's approval panel renders the pending
 * tool call's command in its own monospace block (ui-chat registers
 * `conversation.approval.detail` → `ApprovalCommand`, styled `.command`), while the
 * resolved `displayReason` goes into `.headline`, a plain div with no
 * `white-space: pre-line` — so any `\n` in it collapses and a command embedded in
 * prose ends up buried mid-sentence. Keeping the two in their own channels is what
 * makes the popup readable.
 *
 * The event still carries the command separately (`humanCommand`) because the
 * review list has no host-provided command block next to it.
 */
export function humanBrief(ctx: AskContext, lang: 'zh' | 'en', kinds = askDoubtKinds(ctx)): string {
  const card = toHumanCard(ctx)
  const joiner = lang === 'zh' ? '；' : '; '
  const doubts = kinds.map((k) => DOUBT_COPY[k][lang])
  const parts: string[] = []
  parts.push(`${lang === 'zh' ? '疑点' : 'why it asks'}: ${doubts.length > 0 ? doubts.join(joiner) : (lang === 'zh' ? '规则层要求人工确认' : 'a rule asks a human')}`)
  const scope = [`${lang === 'zh' ? '目标' : 'target'}=${card.targetKind}`, `${lang === 'zh' ? '可逆性' : 'reversibility'}=${card.reversibility}`]
  if (card.fileCount > 0) {
    scope.push(lang === 'zh'
      ? `文件 ${card.fileCount} 个：${card.files.join(', ')}${card.files.length < card.fileCount ? ` 等${card.fileCount}个` : ''}`
      : `${card.fileCount} file(s): ${card.files.join(', ')}`)
  }
  parts.push(`${lang === 'zh' ? '影响面' : 'what it touches'}: ${scope.join(joiner)}`)
  parts.push(COST_COPY[card.reversibility][lang])
  return parts.join('  ·  ')
}

/** The redacted command alone, for the channels that have nowhere else to show it. */
export function humanCommand(ctx: AskContext): string {
  return toHumanCard(ctx).command
}

/** What goes on the durable event, for later attribution. */
export interface EventFields {
  readonly inputDigest?: string
  readonly cwd?: string
  readonly permissionPreset?: string
  readonly sandboxMode?: string
  readonly approvalPolicy?: string
  /** The machine keys of "why it asked", so the panel can localize them. */
  readonly doubtKinds?: readonly DoubtKind[]
  /** The English form of the card the human decided from (audit language). */
  readonly humanBrief?: string
  /** The redacted command on its own, so the review list can show it as code. */
  readonly humanCommand?: string
}

/** The salted pre-image of one event digest: knobs + redacted args, never raw. */
function digestBody(ctx: AskContext): string {
  const k = ctx.knobs
  return JSON.stringify({
    tool: ctx.tool,
    args: redactArgs(ctx.args ?? {}),
    cwd: ctx.cwd ?? '',
    preset: k?.permissionPreset ?? '',
    sandbox: k?.sandboxMode ?? '',
    approval: k?.approvalPolicy ?? '',
  })
}

/**
 * Project for the event log: a salted digest (raw args never land on disk) plus
 * the knobs, so a reviewer can reconstruct *why* the gate saw what it saw.
 * Emits no digest when no hash is injected rather than falling back to an
 * unsalted one — that would be dictionary-reversible across sessions.
 */
export function toEventFields(ctx: AskContext): EventFields {
  const k = ctx.knobs
  const hash = ctx.hash
  return {
    ...(k?.permissionPreset === undefined ? {} : { permissionPreset: k.permissionPreset }),
    ...(k?.sandboxMode === undefined ? {} : { sandboxMode: k.sandboxMode }),
    ...(k?.approvalPolicy === undefined ? {} : { approvalPolicy: k.approvalPolicy }),
    ...(ctx.cwd === undefined || ctx.cwd === '' ? {} : { cwd: ctx.cwd }),
    ...(ctx.targetKind === undefined ? {} : { doubtKinds: askDoubtKinds(ctx) }),
    humanBrief: humanBrief(ctx, 'en'),
    ...(humanCommand(ctx) === '' ? {} : { humanCommand: humanCommand(ctx) }),
    ...(typeof hash !== 'function'
      ? {}
      : { inputDigest: hash(`${ctx.salt ?? ''}\u0000${ctx.callId ?? ''}\u0000${digestBody(ctx)}`) }),
  }
}

/**
 * Fold the three durable tier knobs out of a session event log (last wins).
 * `preset.ts` folds only `permission/preset`; the other two ride the same log.
 * Tolerant of every host line: an unknown shape yields `undefined`, never a
 * wrong value.
 */
export function foldSessionKnobs(events: readonly { type?: string, data?: Record<string, unknown> }[] | undefined): SessionKnobs {
  const out: { permissionPreset?: string, sandboxMode?: string, approvalPolicy?: string } = {}
  if (events === undefined) return out
  for (const ev of events) {
    const data = ev?.data
    if (typeof ev?.type !== 'string' || data === undefined) continue
    const pick = (keys: readonly string[]): string | undefined => {
      for (const key of keys) {
        const v = data[key]
        if (typeof v === 'string' && v !== '') return v
      }
      return undefined
    }
    if (ev.type === 'permission/preset') out.permissionPreset = pick(['preset']) ?? out.permissionPreset
    else if (ev.type === 'sandbox/mode') out.sandboxMode = pick(['mode', 'sandboxMode']) ?? out.sandboxMode
    else if (ev.type === 'approval/policy') out.approvalPolicy = pick(['policy', 'approvalPolicy']) ?? out.approvalPolicy
  }
  return out
}
