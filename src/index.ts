/**
 * dsh-perm-gate — DSH cordis function plugin.
 *
 * Function-plugin contract: exports `name` / `inject` / `Config` / `apply`
 * with NO default export (the DSH Loader unwraps `exports.default ?? exports`,
 * and a stray default would discard the metadata).
 */
import type { Context } from '@deepseek-ai/cordis'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { SandboxController, type SandboxSettings } from './appcontainer/index.js'
import { Config, ensureDataDir, readRulesFromSettings, readVolatileValue, resolveVolatileConfig, resolveConfig, resolveDshHome, resolveDataDir, resolveGatePresets, resolvePermissiveStrategies, resolveRulesFile } from './config.js'
import { appendAllowToSettings, readRulesFileDoc, replaceAllowInSettings, type SettingsRulesScope } from './allowlist.js'
import { mergePresetIntoRaw, PRESET_TABLE_VERSION } from './preset-rules.js'
import { CRED_FAMILY_IDS } from './cred-families.js'
import { runDryRun } from './dry-run.js'
import { configureRouteGuard, type GuardConnection } from './route-guard.js'
import { registerDryRunRoute, registerEventsRoute, registerHealthRoute, registerLearningRoute, registerNetworkRoute, registerReceiverRoute, registerReviewRoutes, registerRulesRoute, registerCredRoute, type SessionSender, type WebServerLike } from './events.js'
// T12 设置数据桥（describe/mutate；client BridgeDocHandle 消费）
import { registerSettingsBridgeRoutes } from './bridge.js'
import type { HostLlmLike } from './host-llm.js'
import { buildReceiverInfo } from './receiver-info.js'
import { composeReviewOpinion } from './feedback.js'
import { DEFAULT_MAX_ARG_CHARS, redactCommandText } from './redact.js'
import { readRulesView, readRulesViewFromSettings } from './rules-view.js'
import { registerGateCommand, type GateRulesView, type GateVerdict } from './tui-command.js'
import { PermGateRuntime, type ApprovalRequestLike, type NetworkApprovalRequest, type PermissiveState, type PreToolDecisionLike, type ToolExecutionLike, type ToolResultLike } from './runtime.js'
import { classifySessions, sweepSessionData } from './session-sweep.js'
import { isHumanFree } from './unattended.js'
import { decideNetworkTarget, type NetworkTarget } from './network.js'
import { NetworkLifecycle, type NetworkConfigSnapshot } from './network-lifecycle.js'
import { RuleWatcher } from './watch.js'

// ─── Cold-start directory bootstrap ─────────────────────────────────────────
// Ensure the plugin data directory exists BEFORE cordis calls apply().
// The DSH framework (or other plugins) may scan dataDir during plugin
// registration — before our apply() entry point runs. If the directory
// is missing at that point, the scan throws and the plugin (or the
// entire profile) fails to load.
//
// This is a belt-and-suspenders approach:
//   1. Module-level: ensure dataDir exists at import time (earliest possible)
//   2. Read paths: check dataDirReady() → return empty defaults if missing
//   3. Write paths: call ensureDataDir() before first write
ensureDataDir(resolveDataDir())

export const name = 'dsh-perm-gate'
/**
 * The `tools` service drives `tools/pre-execute`/`tools/result` (dsh-tools).
 * `webServer` hosts the plugin's HTTP routes; `llm` + `agentDefaultModel` back
 * the `host` llmAssist receiver — all supplied by the dsh runtime through the
 * loader inject (the same pattern dsh-approval-gate demonstrates; probing via
 * `ctx.get` does not cross the plugin's isolated context).
 */
export const inject = ['tools', 'webServer', 'llm', 'agentDefaultModel']

export { Config }

/** The closed approval-outcome vocabulary (anything else is normalized to `unavailable`). */
const APPROVAL_OUTCOMES: ReadonlySet<string> = new Set(['allowed-once', 'rejected', 'cancelled', 'unavailable'])

/** Runtime settings namespace: `permissive` + `permissiveStrategies` (editable in the UI). */
export const PERMISSIVE_NAMESPACE = 'dsh-perm-gate'

/**
 * Minimal face of a cordis context that can observe a service event.
 */
interface EventContextLike {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  on(name: string, listener: (...args: any[]) => any, options?: { prepend?: boolean }): () => void
  effect(cleanup: () => (() => void) | void, label?: string): void
}

/** The flat set of config fields the Permissive tier reads live. */
interface PermissiveSurface {
  permissive?: boolean
  permissiveStrategies?: { trustAutoAllow?: boolean; alwaysConfirm?: boolean; llmAssist?: boolean }
  classifierEndpoint?: string
  classifierModel?: string
  classifierApiKey?: string
  /** Timeout for one llmAssist risk call. */
  riskTimeoutMs?: number
  /** llmAssist receiver source: an OpenAI-compatible endpoint or the DSH host llm service. */
  classifierSource?: string
  /** Optional provider override for the host receiver. */
  classifierProvider?: string
  /** Verdict learning switch + confirmation threshold (neutral-risk ask auto-allow). */
  riskLearning?: boolean
  riskThreshold?: number
  /** Learning sedimentation switch: threshold-reached samples become deterministic auto-allows. */
  riskSediment?: boolean
  /** Editable whitelist, mirrored to the rules file's `allow`. */
  allowlist?: string[]
  /** Editable deny-keyword blacklist; unset applies the inherited preset list. */
  denyKeywords?: string[]
}

/** Column a settings-scope value into the typed live face. */
function asSurface(value: unknown): PermissiveSurface | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as PermissiveSurface
    : undefined
}

/**
 * The `source.kind` the gate stamps on its own block opinions.
 *
 * The host's vocabulary is explicit about this: `source.kind === 'user'` (with an
 * `rpcId`) means *a human typed it*, and `ui-trajectory` / `ui-chat` render any
 * other kind as injected **context**, not as a queued user input. The host's own
 * notices use the same convention (`user-approval`, `policy`, `time-context`…).
 * A gate note is the gate talking, so it must not borrow the human's identity —
 * otherwise the waiting area lists it as a message the person can plan, reorder
 * or resend.
 */
export const BLOCK_NOTE_SOURCE_KIND = 'perm-gate'

/**
 * Deliver the gate's block opinion into the running turn.
 *
 * The opinion is model-facing context, not user input, so this uses the host's
 * injection lane (`agent.inject`: same `next-step` band as steering, but the
 * note waits for the next pre-step instead of waking a driver) and stamps
 * {@link BLOCK_NOTE_SOURCE_KIND} on it. The role stays `user` — that is the only
 * role a model reads as an instruction — but the source says who really spoke.
 *
 * Falls back to {@link buildSessionSender}'s steering lane when no live agent is
 * reachable (a hosted runtime that only exposes the typert gateway): the note
 * then arrives as a steer, which the UI may show as a pending message — worse,
 * but never a dropped block reason.
 */
export function buildBlockNoteSender(get: (name: string) => unknown): SessionSender {
  const steer = buildSessionSender(get, 'steer')
  return async (sessionId, content) => {
    const agents = get('agents') as { get?: (id: string) => { inject?: (msg: unknown) => unknown } | undefined } | undefined
    if (agents !== undefined && typeof agents.get === 'function') {
      const agent = agents.get(sessionId)
      if (agent !== undefined && typeof agent.inject === 'function') {
        try {
          agent.inject({
            id: 'pg-note-' + Date.now().toString(36) + '-' + Math.floor(Math.random() * 1e9).toString(36),
            role: 'user',
            content: [{ type: 'text', text: content }],
            source: { kind: BLOCK_NOTE_SOURCE_KIND },
          })
          return { ok: true, via: 'inject' }
        } catch {
          // fall through to the steering lane
        }
      }
    }
    return steer(sessionId, content)
  }
}

/**
 * Deliver a message into a conversation. A DSH user message content must be a
 * block array — a bare string is rendered per character by the GUI — and two
 * channels are tried in order: the typert gateway, then the live agent's own
 * inbox method.
 *
 * `mode` picks the lane, and the lanes are physically different queues:
 *
 * - `queue` → `agent.followup` → **next-turn**: a new user turn. That is the
 *   lane for an instruction the person means to type (the review page's
 *   "撤销此改动"), and it shares the queue the user's own input waits in.
 * - `steer` → `agent.steer` → **next-step**: lands beside the tool result that
 *   is about to be delivered, inside the *running* turn. That is the lane for
 *   the gate's own block opinion — it must not cost the user a turn, must not
 *   look like something they typed, and must reach the model at the very next
 *   step boundary rather than after the turn ends.
 */
export function buildSessionSender(
  get: (name: string) => unknown,
  mode: 'queue' | 'steer' = 'queue',
): SessionSender {
  return async (sessionId, content) => {
    const textBlock = [{ type: 'text', text: content }]
    const gateway = get('typertGateway') as { invoke?: (req: unknown) => Promise<unknown> } | undefined
    if (gateway !== undefined && typeof gateway.invoke === 'function') {
      try {
        await gateway.invoke({ namespace: 'session', method: 'prompt', args: { sessionId, mode, content: textBlock } })
        return { ok: true, via: 'gateway' }
      } catch {
        // fall through to the agent channel
      }
    }
    const agents = get('agents') as {
      get?: (id: string) => { followup?: (msg: unknown) => unknown; steer?: (msg: unknown) => unknown } | undefined
    } | undefined
    if (agents !== undefined && typeof agents.get === 'function') {
      const agent = agents.get(sessionId)
      // The fallback stays on the requested lane: silently degrading a steer to
      // followup would put the block opinion back in the user's turn queue — the
      // exact confusion this lane split exists to remove.
      const push = mode === 'steer' ? agent?.steer : agent?.followup
      if (agent !== undefined && typeof push === 'function') {
        push.call(agent, {
          id: `pg-${mode}-` + Date.now().toString(36) + '-' + Math.floor(Math.random() * 1e9).toString(36),
          role: 'user',
          content: textBlock,
          source: { kind: 'user' },
        })
        return { ok: true, via: mode }
      }
    }
    return { ok: false, error: '没有可用的消息投递通道' }
  }
}

/**
 * Build the `approval/request` listener (exported for tests).
 *
 * Two jobs, in this order:
 *
 * 1. **Answer an escalation the gate already decided.** A sandbox escalation is
 *    raised by `approveEscalation` from *inside* a shell/filesystem tool body —
 *    after `tools/pre-execute` settled — so the gate's own allow never reaches it
 *    and a call it auto-allowed would still prompt the human for the privilege
 *    widening. {@link PermGateRuntime.answerEscalation} returns `allowed-once` for
 *    exactly that case (the Permissive tier on, `trustEscalation` on, a positively
 *    cleared `callId` with a matching tool, a recognized escalation reason and
 *    target mode) and `undefined` for every other request, which then delegates
 *    unchanged.
 * 2. **Record the terminal outcome** of an ask the gate did raise. This is
 *    best-effort: a throw here would be normalized by the approval service to
 *    `unavailable` — a rejection on the human's behalf.
 */
export function makeApprovalAnswerer(
  runtime: Pick<PermGateRuntime, 'settleAskOutcome' | 'answerEscalation'>,
): (req: unknown, next: () => Promise<unknown>) => Promise<unknown> {
  return async (req, next) => {
    let answered: string | undefined
    try {
      answered = runtime.answerEscalation(req as ApprovalRequestLike)
    } catch {
      // A gate failure must never reject on the human's behalf: fall through to
      // the ordinary answerers.
      answered = undefined
    }
    if (answered !== undefined) return answered
    const outcome = await next()
    try {
      const callId = (req as { callId?: unknown } | null | undefined)?.callId
      runtime.settleAskOutcome(typeof callId === 'string' ? callId : '', String(outcome ?? ''))
    } catch {
      // Recording must never influence the approval outcome.
    }
    return outcome
  }
}

/**
 * Build the `tools/pre-execute` waterfall listener (exported for tests).
 *
 * The llmAssist refinement is awaited **before** the decision leaves the
 * waterfall. An ask that has been returned to the host is already on its way to
 * the approval answerers, and DSH offers no API to retract it — the request's
 * own `signal` can only settle it `cancelled` — so a `safe` verdict learned
 * afterwards could be *recorded* but never acted on: the human still had to
 * click. Grading here is what turns `safe` into a real auto-allow and keeps the
 * prompt for the genuinely uncertain verdicts only (`risky:neutral`,
 * `unresolved`, transport failure). The wait is bounded by the classifier's own
 * `riskTimeoutMs` (default 20 s), and a grader failure keeps the original ask
 * (fail-closed).
 */
export function makePreExecuteListener(
  runtime: Pick<PermGateRuntime, 'decideExecution' | 'refineAsk' | 'beginShellExecution'> & Partial<Pick<PermGateRuntime, 'sandboxRewrite' | 'unattendedModeOf' | 'resolveYolo' | 'resolveSafetyNet'>>,
  feedback?: (exec: ToolExecutionLike, decision: PreToolDecisionLike) => void,
): (exec: ToolExecutionLike, next: () => Promise<unknown>) => Promise<unknown> {
  return async (exec, next) => {
    const decision = runtime.decideExecution(exec)
    // The sanctioned "let it run" seam: register for network attribution, apply the
    // AppContainer rewrite if enabled, then hand to the next waterfall listener.
    const allowAndRun = async (): Promise<unknown> => {
      runtime.beginShellExecution(exec)
      if (typeof runtime.sandboxRewrite === 'function') {
        const rewrite = await runtime.sandboxRewrite(exec)
        if (rewrite !== undefined) {
          if (rewrite.kind === 'deny') return { kind: 'deny' as const, reason: rewrite.reason }
          ;(exec as { arguments: Record<string, unknown> }).arguments = {
            ...exec.arguments,
            command: rewrite.command,
          }
        }
      }
      return next()
    }

    // Human-free tiers — never a human prompt. A bare allow runs as usual; a
    // deterministic deny blocks and feeds back; an ask is settled by whoever the tier put
    // in the human's seat: YOLO hands what the mechanical floor could not name to the
    // review model (and a grader throw fails open to allow), while the mechanical tier
    // stops AT the floor and calls no model at all. Both block and feed the opinion back
    // on a hit. `safety-net-ask` is NOT human-free — it is the explicit keep-the-person
    // answer (and the one entry that beats a global yolo) — so it falls through to the
    // ordinary waterfall below. Probed via `?.` so a stub/embedded runtime without the
    // tier surface behaves as non-unattended.
    const mode = runtime.unattendedModeOf?.(exec) ?? null
    if (mode !== null && isHumanFree(mode)) {
      if (decision === undefined) return allowAndRun()
      if (decision.kind === 'deny') {
        feedback?.(exec, decision)
        return decision
      }
      let resolved: PreToolDecisionLike | undefined
      try {
        resolved = mode === 'safety-net-passthrough'
          ? runtime.resolveSafetyNet?.(exec, decision)
          : await runtime.resolveYolo?.(exec, decision)
      } catch {
        resolved = undefined // fail-open: could not grade → allow ("其余放行")
      }
      if (resolved === undefined) return allowAndRun()
      feedback?.(exec, resolved)
      return resolved
    }

    // Passthrough (allow / stand-down) and a hard-deny need no grading.
    if (decision === undefined) {
      return allowAndRun()
    }
    if (decision.kind !== 'ask') {
      // A deterministic deny (P0 hard-deny / deny-keyword / rule) never reaches a
      // human; feed the structured opinion back so the main LLM stops retrying
      // variants — the same guidance cc-safety-net attaches to its BLOCKED message.
      feedback?.(exec, decision)
      return decision
    }
    // A cancelled call is never worth a model round-trip; the registry rechecks
    // cancellation after this gate settles.
    if (exec.signal?.aborted === true) return decision
    let refined: PreToolDecisionLike | undefined
    try {
      refined = await runtime.refineAsk(exec, decision)
    } catch {
      return decision // fail-closed: keep the human ask
    }
    if (refined === undefined) return allowAndRun()
    // Still an ask: the human decides. Register optimistically so a call they
    // approve is attributable; a rejection is dropped by the abort/settle path.
    if (refined.kind === 'ask') runtime.beginShellExecution(exec)
    // A degraded-review block (`rulesFallback` with no reviewer) is a deny nobody
    // ever saw a popup for — the same opinion the YOLO path owes the main LLM.
    if (refined.kind === 'deny') feedback?.(exec, refined)
    return refined
  }
}

export function apply(ctx: Context, config: Record<string, unknown> = {}): PermGateRuntime {
  // Runtime-adjustable config: 0.1.7 hands `.volatile()` fields to apply() as
  // live refs; `current()` shallow-resolves one snapshot per read.
  let current: () => PermissiveSurface & Record<string, unknown> =
    () => resolveVolatileConfig(config) as never

  // ─── Rules (volatile `rules` field on this entry) ─────────────────────────
  // The rules document is a `.volatile()` whole-object field of the plugin's
  // own entry (0.1.7 has no second projectable namespace). Unconfigured
  // (bare defaults) -> undefined -> the rules file stays the source.
  const readRulesDocument = (): ReturnType<typeof readRulesFromSettings> =>
    readRulesFromSettings({ get: () => readVolatileValue(config.rules) })

  // ─── Host settings seam (allowlist write-back) ────────────────────────────
  // The `settings` service mutates this entry's own config in the active
  // profile patch (agent-default-model injects the same service). Its writes
  // land in the `rules` volatile field, whose change watcher below reloads the
  // runtime — so an "allow always" / allowlist edit takes effect on the next
  // tool call even when the rules document (not the file) is the live source.
  // The inject is a child effect: a host without the settings service leaves
  // the ref unset and the runtime falls back to its rules-file write paths.
  const ENTRY_ID = 'dsh-perm-gate'
  // compat-legacy:三代宿主的 settings 服务面(≤0.1.5 的方法都是可选——按线出现)。
  interface SettingsServiceLike {
    update(ns: string, patch: object): Promise<void>
    register?(ns: string, schema: unknown, options?: { base?: unknown }): unknown
    installSection?(owner: unknown, ns: string, schema: unknown, entry: unknown, hooks: {
      setSource: (source: unknown) => void
      onChange?: () => void
    }): unknown
    configure?(options: unknown, fiber: unknown): unknown
  }
  const settingsRef: { svc?: SettingsServiceLike } = {}
  // 预设拒绝表播种：一次性、只走宿主设置面（写回落进 profile patch 的本插件
  // config 条目）。刻意不再写插件自有的 `perm-gate/rules.yml` —— 那是用户手维护的
  // 规则源，混进 51 条预设会让「我的规则」与「插件注入的规则」不可区分。
  // 两条经实测定下的约束：① 必须在各分支「注册完成之后」调（0.1.5 上 ns 要等
  // installSection 才注册，提前写报 `settings namespace ... is not registered`）；
  // ② 规则与幂等位必须合成一次 update（拆两次时 0.1.7 第二次报 `Plugin entry ... is
  // no longer configurable`，幂等位永远落不下去 ⇒ 用户全删后会被重新塞回）。
  // 写失败不阻断启动也不置幂等位 ⇒ 下次激活重试。
  const seedPresetDenyTable = (svc: SettingsServiceLike): void => {
    void (async () => {
      // 水位线代替布尔位：首装（未播）全量注入；升版后只补新增 id（merge 按 tag 幂等，
      // 用户撤销过的条目永不复活），补完把 shipped 版本写回。
      if (current().presetRulesSeeded === true && Number(current().presetRulesVersion ?? 0) >= PRESET_TABLE_VERSION) return
      const merged = mergePresetIntoRaw(readVolatileValue(config.rules))
      await svc.update(ENTRY_ID, { rules: merged.doc, presetRulesSeeded: true, presetRulesVersion: PRESET_TABLE_VERSION })
      console.log(`[dsh-perm-gate] preset deny table seeded via settings (+${merged.added} rules)`)
    })().catch((e: unknown) => {
      console.warn('[dsh-perm-gate] preset deny table 播种失败（不阻断启动，下次激活重试）:', e)
    })
  }
  ctx.inject(['settings'], (child) => {
    const svc = (child as unknown as { settings?: SettingsServiceLike }).settings
    settingsRef.svc = svc
    if (svc === undefined) return
    // setSource 换绑运行时读取源:source 可能是 () => values(≤0.1.5 scope.get)
    // 或普通对象;base 与运行时读分用两个 resolve(手册 §P1-3)。
    const rebindFrom = (source: unknown) => {
      current = () => resolveVolatileConfig(
        (typeof source === 'function' ? (source as () => Record<string, unknown>)() : (source ?? config)) as Record<string, unknown>,
      ) as never
    }
    const seedDoc = () => ({ ...(readRulesFileDoc(rulesFilePath) as Record<string, unknown>), initialized: true })
    const seedUpdate = (): Promise<void> => svc.update(ENTRY_ID, { rules: seedDoc() })
    // F4 加固（spec served 段判「无论如何无条件做」）：宿主 installSection 在
    // register 之后同步调 setSource（dsh-settings 0.1.5 lib/index.js:332），换绑
    // 或 onChange 抛错会从 installSection 一路抛穿插件加载、连带注册失败——
    // 这里兜住异常保住注册（卡派发依赖 ns∈served，注册比换绑成败更金贵）。
    const guardedSetSource = (source: unknown) => {
      try {
        rebindFrom(source)
        hooks.onChange()
      } catch (e) {
        console.warn('[dsh-perm-gate] setSource rebind failed (registration kept):', e)
      }
    }
    const hooks = {
      setSource: guardedSetSource,
      onChange: () => { applyVolatileUpdate() },
    }
    // Activation-time seed: a never-configured `rules` field is populated once
    // — from the rules file when one exists (implicit migration), otherwise a
    // bare starter document — and marked `initialized`, so the panel shows a
    // live rules document from the first boot instead of a missing-file
    // fallback. The field watcher below picks the seed up via reload.
    // ── 三代 waist:三分支执行体互斥(P1-1/P1-2),register-retry 仅存活于
    // 兜底分支且在 rc.1+ 永不命中;rc.1+ 不引入 configure(P1-5)。
    if (typeof svc.installSection === 'function') {
      console.warn('[dsh-perm-gate] settings generation = service.installSection (0.1.2/0.1.5 line)')
      svc.installSection(ctx, ENTRY_ID, Config, resolveConfig(config), {
        setSource: guardedSetSource,
        onChange: () => { applyVolatileUpdate() },
      })
      if (readRulesDocument() === undefined) {
        void seedUpdate().catch((e: unknown) => {
          console.warn('[dsh-perm-gate] legacy seed update failed:', e)
        })
      }
      seedPresetDenyTable(svc)
      return
    }
    void (async () => {
      try {
        // 变量说明符:dsh-settings 现为 optional peer(T35,2026-10-07——dependencies
        // 硬钉 0.1.1-rc.2 已删:六线运行时它本来就无效——0.1.5 分支互斥不加载、老线
        // nested 链接悬空后动态 import 经 node 向上解析落宿主自身副本,见
        // cross-version-adaptation-all/findings.md T10b 附录)。变量形式让 TS 按 any
        // 解析不做模块查证;另注意 ctx.get 不跨插件隔离上下文(index.ts:44),
        // legacy 分支只能动态 import,不能 ctx.get 直取宿主单例。
        const legacySpecifier = '@deepseek-ai/dsh-settings'
        const legacy = (await import(legacySpecifier)) as {
          installSettingsSection?: (...args: unknown[]) => unknown
          settingsNamespace?: (ns: string) => unknown
        }
        if (typeof legacy.installSettingsSection === 'function' && typeof legacy.settingsNamespace === 'function') {
          console.warn('[dsh-perm-gate] settings generation = module.installSettingsSection (0.1.0/0.1.1 line)')
          legacy.installSettingsSection(ctx, legacy.settingsNamespace(ENTRY_ID), Config, resolveConfig(config), {
            setSource: (source: unknown) => {
              rebindFrom(source)
              hooks.onChange()
            },
            onChange: () => { applyVolatileUpdate() },
          })
          if (readRulesDocument() === undefined) {
            await seedUpdate().catch((e: unknown) => {
              console.warn('[dsh-perm-gate] legacy seed update failed:', e)
            })
          }
          seedPresetDenyTable(svc)
          return
        }
      } catch {
        // 模块级 legacy API 缺失/导入失败 → 落到 rc.1 兜底
      }
      console.warn('[dsh-perm-gate] settings generation = rc1.loader (rc.1+: loader 自动注册 ns,update 直接成功;register-retry 兜底永不命中)')
      if (readRulesDocument() === undefined) {
        void (async () => {
          try {
            await seedUpdate()
          } catch (e: unknown) {
            const message = e instanceof Error ? e.message : String(e)
            // register-retry 兜底:rc.1+ 上 ns 已被 loader 占用,永不命中
            if (!/not registered/i.test(message) || typeof svc.register !== 'function') {
              throw e
            }
            console.warn(`[dsh-perm-gate] legacy fallback: registering settings namespace ${ENTRY_ID}`)
            svc.register(ENTRY_ID, Config, { base: { rules: seedDoc() } })
            await seedUpdate()
            console.warn('[dsh-perm-gate] legacy fallback registered + seeded')
          }
        })().catch((e: unknown) => {
          console.warn('[dsh-perm-gate] rules seed write failed:', e)
        })
      }
      seedPresetDenyTable(svc)
    })()
  })

  const settingsWrite = (write: (scope: SettingsRulesScope, seed: unknown) => Promise<boolean>): boolean => {
    const svc = settingsRef.svc
    if (svc === undefined) return false
    const scope: SettingsRulesScope = {
      get: () => readVolatileValue(config.rules),
      update: async (section) => { await svc.update(ENTRY_ID, { rules: section }) },
    }
    void write(scope, readRulesFileDoc(rulesFilePath)).catch((e: unknown) => {
      console.warn('[dsh-perm-gate] settings rules write failed:', e)
    })
    return true
  }

  // Plugin-owned data files live under $DSH_HOME (node_modules may be
  // read-only). The default resolves to `$DSH_HOME` / `~/.dsh`, so a profile
  // entry that omits `config` still records events, snapshots and learning.
  const dataDir = resolveDataDir(typeof config.dshHome === 'string' ? config.dshHome : undefined)

  const rulesFilePath = resolveRulesFile(typeof config.rulesFile === 'string' ? config.rulesFile : undefined, dataDir)

  // 预设拒绝表的播种在上面的 settings inject 回调里（那里才有 svc）。

  // Host model-group services (typed minimally; supplied by the dsh runtime
  // through the loader `inject` — dsh-approval-gate demonstrates the same
  // contract). The llm service backs the `host` receiver; agentDefaultModel
  // supplies the current model-group selection.
  const injected = ctx as unknown as { webServer?: unknown; llm?: unknown; agentDefaultModel?: unknown; get(name: string): unknown }
  const fallbackGet = (name: string): unknown => {
    try {
      return injected.get(name)
    } catch {
      return undefined
    }
  }
  const llmService = (injected.llm ?? fallbackGet('llm')) as { stream?: unknown } | undefined
  const hostLlm = llmService !== null && typeof llmService === 'object' && typeof llmService.stream === 'function'
    ? (llmService as unknown as HostLlmLike)
    : undefined
  const hostModelService = injected.agentDefaultModel ?? fallbackGet('agentDefaultModel')

  // Host log channel, probed rather than assumed: cordis exposes `ctx.logger`,
  // but the shape moved between DSH lines. Falls back to console so a warning
  // is never silently dropped — and never throws, because these calls happen
  // inside error handlers where a throw would escalate into a host crash.
  const ctxLogger = (() => {
    const candidate = (ctx as unknown as { logger?: unknown }).logger
    if (candidate !== null && typeof candidate === 'object' && typeof (candidate as { warn?: unknown }).warn === 'function') {
      return candidate as { warn(message: string): void }
    }
    return undefined
  })()
  const loggerWarn = (message: string): void => {
    try {
      if (ctxLogger !== undefined) ctxLogger.warn(message)
      else console.warn(message)
    } catch {
      // A throwing logger must never become an unhandled error.
    }
  }

  // The live approval service, captured by the optional inject below. Its
  // `effectivePolicy` tells the gate whether an ask can reach a human at all.
  //
  // DUAL-VERSION NOTE (DSH 0.1.1-rc.2 and 0.1.2-rc.1): `effectivePolicy` is a
  // **private** method of the user-approval service in BOTH versions
  // (packages/interaction/user-approval/src/index.ts, `private effectivePolicy`).
  // It is therefore a duck-typed, non-contract dependency: read it only through
  // a `typeof` probe, never assume it exists, and never let a failure escape
  // (a throw would be normalized by the approval seam into a rejection on the
  // human's behalf). The public fallback is the `agents.get(id).followup(...)`
  // channel in buildSessionSender.
  let approvalService: {
    effectivePolicy?: (session: unknown) => unknown
    /** Ask the composed answerers to decide one readonly request. */
    request?: (req: unknown) => Promise<unknown>
  } | undefined

  const runtime = new PermGateRuntime({
    // The host hands `.volatile()` fields to apply() as **live refs**. Resolve
    // them once before spreading, or a ref object becomes a static option — the
    // ruleset default among them, where no deny/ask branch matches it and every
    // unmatched call was allowed unreviewed (issue #6). Anything that must stay
    // live is read through its own `read*` hook below.
    ...resolveVolatileConfig(config),
    // Read live *and* validated: `coerceRuleAction` refuses a non-literal value
    // instead of letting it fall through the runtime's action branches.
    readDefaultAction: () => current().defaultAction,
    // Learning scope is read live, like the threshold: flipping the setting must
    // take effect on the next decision, not on the next restart.
    readLearningScope: () => current().learningScope,
    // The runtime acts for one session at a time; the scoped key namespace is
    // built from whichever session the current call belongs to.
    // Session identity: the runtime reports it per execution through the gate
    // hook; this instance-level fallback is only used by the settings routes,
    // which are cross-session and therefore leave session-scoped learning idle.
    sessionId: () => undefined,
    hostLlm,
    // Raise a network approval through the DSH approval seam. The service
    // applies the session policy, routes the prompt to the agent, and appends
    // the `approval/asked`/`approval/decided` audit pair. Everything that is
    // not an explicit `allowed-once` fails closed to `unavailable`, and the
    // gate turns that into a block.
    requestApproval: async (req: NetworkApprovalRequest) => {
      const svc = approvalService
      if (svc === undefined || typeof svc.request !== 'function') return 'unavailable'
      try {
        const outcome = await svc.request({
          agent: req.agent,
          toolName: req.toolName,
          ...(req.callId !== undefined ? { callId: req.callId } : {}),
          reason: req.reason,
          // Host-sanctioned presentation field (`ApprovalRequestEvent.displayReason`):
          // read by the answerer UI, deliberately not written to the audit pair. The
          // service persists only id/toolName/callId/reason, so forwarding it costs
          // nothing on hosts that ignore it.
          ...(req.displayReason !== undefined ? { displayReason: req.displayReason } : {}),
          ...(req.signal !== undefined ? { signal: req.signal } : {}),
        })
        return APPROVAL_OUTCOMES.has(String(outcome))
          ? outcome as 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'
          : 'unavailable'
      } catch {
        // No open turn, a missing answerer, or a seam failure: never an allow.
        return 'unavailable'
      }
    },
    // Read the Permissive tier live so the UI card's switches take effect on
    // the next tool call (no reload). Falls back to the composition entry.
    readPermissive: (): PermissiveState => {
      const c = current()
      return {
        enabled: c.permissive ?? false,
        strategies: resolvePermissiveStrategies(c.permissiveStrategies),
      }
    },
    // Read the YOLO switch live so the settings-card toggle takes effect on the next tool
    // call. It is the switch behind the `permissive-yolo` tier only — never a flow added to
    // sessions that did not select it.
    readYolo: () => current().yolo ?? false,
    // YOLO-only narrowing: stop treating "the target could not be pinned down" as danger.
    // Invisible content, deletes, remote writes and every deterministic floor stay armed.
    readYoloWorkspaceExempt: () => current().yoloWorkspaceExempt === true,
    // The two `safenet` switches, read live: each controls whether one implementation
    // exists, and each implementation owns one preset, so presets never cross.
    readSafenetPass: () => current().safenetPass ?? true,
    readSafenetAsk: () => current().safenetAsk ?? false,
    // Protected-branch push floor opt-out, read live so the settings-card toggle takes effect
    // on the next tool call. Default false keeps the floor; true steps aside to the seeded
    // git.push-force ask (and exempts the flat push keywords). See runtime.ts liveAllowProtectedBranchPush.
    readAllowProtectedBranchPush: () => current().allowProtectedBranchPush ?? false,
    // Credential-family ladder, readwrite rung: the exempted family ids, filtered to the
    // roster (a typo in the stored list must not read as "exempt everything guessed").
    readCredWriteExemptFamilies: () => {
      const c = current()
      const raw = Array.isArray(c.credWriteExemptFamilies) ? c.credWriteExemptFamilies : []
      return raw.filter((f): f is string => typeof f === 'string' && (CRED_FAMILY_IDS as readonly string[]).includes(f))
    },
    // Degraded review: when no reviewer can grade an ask (none configured, or the
    // endpoint gave up), the deterministic nets decide instead of a popup nobody
    // answers — a cc-safety-net-class gate that blocks named danger and runs the rest.
    readRulesFallback: () => current().rulesFallback ?? false,
    // Script review (on by default): the body of every script a call runs rides the
    // review, so neither the grader nor the human is judging a bare filename.
    readScriptReview: () => current().scriptReview ?? true,
    // Per-argument character ceiling for the grader payload (issue #12): long
    // commands reach the review model intact instead of folding to a hash marker.
    readGraderArgMaxChars: () => current().graderArgMaxChars ?? DEFAULT_MAX_ARG_CHARS,
    // Read the llmAssist receiver (endpoint/model/secret/timeout) live from the
    // same namespace, so editing the settings card applies to the next tool call.
    readClassifyConfig: () => {
      const c = current()
      const source = c.classifierSource === 'host' ? 'host' : 'custom'
      return {
        endpoint: c.classifierEndpoint,
        // Host mode: an unset model means "inherit the host selection" — the old
        // schema default (`deepseek-chat`) came back on every clear and was then
        // treated as an explicit override, so provider and model diverged (issue
        // #8). Custom-endpoint mode keeps the historical default.
        model: typeof c.classifierModel === 'string' && c.classifierModel !== ''
          ? c.classifierModel
          : source === 'custom' ? 'deepseek-chat' : undefined,
        apiKey: c.classifierApiKey,
        timeoutMs: c.riskTimeoutMs ?? 20_000,
      }
    },
    // Host reviews: an empty effort sends no `reasoningEffort` at all, so the host
    // model configuration decides instead of a value it may reject (issue #8).
    readClassifyEffort: () => {
      const effort = current().classifierEffort
      return typeof effort === 'string' && effort !== '' ? effort : undefined
    },
    // Read the verdict-learning switch and threshold live.
    readRiskLearning: () => {
      const c = current()
      return {
        enabled: c.riskLearning ?? false,
        threshold: c.riskThreshold ?? 3,
      }
    },
    // Read the deny-keyword blacklist live; unset (not an array) applies the preset.
    readDenyKeywords: () => {
      const c = current()
      return Array.isArray(c.denyKeywords) ? c.denyKeywords : undefined
    },
    // Appended blacklist entries (long-tail secrets of the user's own) and the declared
    // credential paths: both read live, so an edit in the settings card applies to the
    // next tool call without a reload.
    readDenyKeywordsExtra: () => {
      const c = current()
      return Array.isArray(c.denyKeywordsExtra) ? c.denyKeywordsExtra : []
    },
    // Tool names exempt from the deny-keyword layer only (issue #11); read live so a
    // settings-card edit lands on the next call. Schemastery fills the preset default
    // when unset, so an array (including an explicit []) passes straight through; a
    // non-array (a host that froze the field away) yields undefined and the runtime
    // falls back to the preset. Only an explicit [] disables the exemption.
    readDenyKeywordExemptTools: () => {
      const c = current()
      return Array.isArray(c.denyKeywordExemptTools) ? c.denyKeywordExemptTools : undefined
    },
    readCredentialPaths: () => {
      const c = current()
      return Array.isArray(c.credentialPaths) ? c.credentialPaths : []
    },
    // Which argument fields count as prose is a per-deployment fact (every host ships new
    // document keys); read both lists live so an edit in the settings card applies to the
    // next call rather than to the next restart.
    readExtraContentArgKeys: () => {
      const c = current()
      return Array.isArray(c.extraContentArgKeys) ? c.extraContentArgKeys : []
    },
    readExtraOperationArgKeys: () => {
      const c = current()
      return Array.isArray(c.extraOperationArgKeys) ? c.extraOperationArgKeys : []
    },
    // Learning sedimentation: threshold-reached samples become deterministic allows.
    readRiskSediment: () => current().riskSediment ?? true,
    // llmAssist receiver source: custom OpenAI-compatible endpoint or the host llm service.
    readClassifySource: () => (current().classifierSource === 'host' ? 'host' : 'custom'),
    readHostModel: () => {
      const c = current()
      let selection: { provider?: unknown; model?: unknown } | undefined
      try {
        selection = (hostModelService as { currentSelection?: () => { provider?: unknown; model?: unknown } } | undefined)?.currentSelection?.()
      } catch {
        selection = undefined
      }
      const provider = typeof c.classifierProvider === 'string' && c.classifierProvider !== ''
        ? c.classifierProvider
        : (typeof selection?.provider === 'string' && selection.provider !== '' ? selection.provider : 'deepseek-official')
      const model = typeof c.classifierModel === 'string' && c.classifierModel !== ''
        ? c.classifierModel
        : (typeof selection?.model === 'string' && selection.model !== '' ? selection.model : 'deepseek-v4-flash')
      return { provider, model }
    },
    learningFile: typeof config.learningFile === 'string' && config.learningFile !== ''
      ? config.learningFile
      : join(dataDir, 'learning.json'),
    // The rules document lives in the plugin's data dir by default, so a
    // `$DSH_HOME/perm-gate/rules.yml` the user writes is actually loaded without
    // also having to declare `rulesFile` in the composition entry.
    rulesFile: rulesFilePath,
    // Settings-sourced rules take precedence over the file when present.
    readRulesDocument,
    // Allowlist write-back through the settings service (this entry's own
    // `rules` config field, seeded from the file document on first write);
    // a falsy verdict (service not wired) falls back to the rules file.
    allowlistWriter: {
      append: (pattern: string, reason: string) => settingsWrite(
        (scope, seed) => appendAllowToSettings(scope, pattern, reason, seed),
      ),
      replace: (patterns: readonly string[], reason: string) => settingsWrite(
        (scope, seed) => replaceAllowInSettings(scope, patterns, reason, seed),
      ),
    },
    // The whole gate is scoped to the presets that opt into it (default: the
    // `permissive` tier this plugin adds); elsewhere it stands down entirely.
    gatePresets: resolveGatePresets(
      Array.isArray(config.gatePresets) ? config.gatePresets as string[] : undefined,
    ),
    // Third-party read-only tools the user classified as safe; the built-in
    // read-only/internal sets already cover DSH's own tools.
    autoAllowTools: Array.isArray(config.autoAllowTools) ? config.autoAllowTools as string[] : undefined,
    // `approval: never` rejects every request before any answerer runs, so an
    // ask the gate cannot answer must pass through instead of denying.
    //
    // Capability probe, not a version check: `effectivePolicy` is private in
    // both DSH 0.1.1-rc.2 and 0.1.2-rc.1, so an absent or throwing reader means
    // "unknown policy" — return undefined and let the ask stand (the approval
    // seam then decides). Never surface the failure to the decision path.
    readApprovalPolicy: (exec: ToolExecutionLike): string | undefined => {
      const read = approvalService?.effectivePolicy
      if (typeof read !== 'function') return undefined
      try {
        const policy = read.call(approvalService, exec.agent?.session)
        return typeof policy === 'string' ? policy : undefined
      } catch {
        return undefined
      }
    },
    eventsFile: typeof config.eventsFile === 'string' && config.eventsFile !== ''
      ? config.eventsFile
      : join(dataDir, 'events.jsonl'),
    // Per-event pre-change snapshots back the review page's diff/revert plane.
    snapshotsDir: typeof config.snapshotsDir === 'string' && config.snapshotsDir !== ''
      ? config.snapshotsDir
      : join(dataDir, 'snapshots'),
  } as never)

  // Session-lifecycle sweep: on startup and hourly, classify every session the
  // gate holds data for against DSH's workspace store, and drop the
  // authorization-chain data (decision events + pre-change snapshots) of
  // sessions that were archived or no longer exist. The store is read-only
  // here and every failure is fail-open (a skipped round retries in an hour);
  // the timers are unref'd so cleanup never holds the process open.
  if (config.sessionSweep !== false) {
    const storeFile = typeof config.workspaceStoreFile === 'string' && config.workspaceStoreFile !== ''
      ? config.workspaceStoreFile
      : join(resolveDshHome(typeof config.dshHome === 'string' ? config.dshHome : undefined), 'storages', 'workspace.json')
    const sweepEventsFile = typeof config.eventsFile === 'string' && config.eventsFile !== ''
      ? config.eventsFile
      : join(dataDir, 'events.jsonl')
    const sweepSnapshotsDir = typeof config.snapshotsDir === 'string' && config.snapshotsDir !== ''
      ? config.snapshotsDir
      : join(dataDir, 'snapshots')
    const sweepOnce = (): void => {
      try {
        const cls = classifySessions(readFileSync(storeFile, 'utf8'))
        if (cls === null) return // torn read / format change — retry next round
        sweepSessionData({ classification: cls, eventsFile: sweepEventsFile, snapshotsDir: sweepSnapshotsDir })
      } catch (e) {
        console.warn('[dsh-perm-gate] session sweep skipped:', e instanceof Error ? e.message : e)
      }
    }
    const first = setTimeout(sweepOnce, 0)
    const hourly = setInterval(sweepOnce, 60 * 60 * 1000)
    hourly.unref?.()
    ctx.effect(() => () => {
      clearTimeout(first)
      clearInterval(hourly)
    }, 'dsh-perm-gate: session sweep')
  }

  /**
   * The network-relevant slice of a settings surface, as a comparison key.
   * Used to decide whether a settings edit needs a proxy rebind at all — an
   * unrelated edit (say, the allowlist) must not close and reopen the proxy.
   */
  const networkKeyOf = (source: unknown): string => {
    const s = (source ?? {}) as Record<string, unknown>
    return JSON.stringify([
      s.networkEnabled, s.networkMode, s.networkUnlisted, s.networkLoopback,
      s.networkBind, s.networkPort, s.networkNoProxy, s.networkInjectEnv,
    ])
  }
  // Forward references, resolved during apply before any UI edit can fire:
  // the settings watch only ever runs on a later user action. Held in an
  // object so the mutable slots stay lint-clean and the intent is explicit.
  const networkRefs: {
    rebind?: () => void
    snapshot?: () => unknown
    appliedKey?: string
  } = {}

  // ─── 0.1.7 declarative settings ───────────────────────────────────────────
  // The volatile fields render the settings form and arrive as live refs;
  // each committed edit raises ONE `loader/volatile-update` (no remount).
  // The host no longer seeds settings (there is no write path): an empty
  // `allowlist` keeps the rules-file default via `runtime.allowlist()`.
  let lastRulesDocKey: string | undefined
  // Root compile-time inputs (default action, path case-fold). Seeded on the first
  // pass so a startup value is not mistaken for an edit.
  let lastStaticKey: string | undefined
  function applyVolatileUpdate(): void {
    const next = asSurface(current())
    if (next !== undefined) {
      if (Array.isArray(next.allowlist)) {
        runtime.setAllowlist(next.allowlist.filter((x): x is string => typeof x === 'string'))
      }
      // A network knob changed: re-mount the proxy so the card's switches
      // take effect without a plugin reload. Only a rebind-relevant edit
      // triggers it.
      const key = networkKeyOf(next)
      if (networkRefs.appliedKey !== undefined && networkRefs.appliedKey !== key) {
        networkRefs.appliedKey = key
        networkRefs.rebind?.()
      } else if (networkRefs.appliedKey === undefined) {
        networkRefs.appliedKey = key
      }
    }
    // A rules edit reloads the runtime so the new ruleset takes effect on the
    // next tool call (allowlist/network edits must not pay for a reload).
    const rulesDoc = readRulesDocument()
    const rulesKey = rulesDoc === undefined ? '' : JSON.stringify(rulesDoc)
    if (rulesKey !== lastRulesDocKey) {
      const changed = lastRulesDocKey !== undefined
      lastRulesDocKey = rulesKey
      if (changed) runtime.reload()
    }
    // The root `defaultAction` (and the path case-fold) are compile-time inputs of
    // the ruleset. Without this the settings switch persisted but never reached the
    // live ruleset — "default value changes also miss invalidation" (issue #6).
    const staticKey = `${String(current().defaultAction)}\u0000${String(current().caseInsensitivePaths)}`
    if (lastStaticKey === undefined) {
      lastStaticKey = staticKey
    } else if (lastStaticKey !== staticKey) {
      lastStaticKey = staticKey
      runtime.reload()
    }
  }
  ;(ctx as unknown as EventContextLike).on('loader/volatile-update', () => {
    applyVolatileUpdate()
  })

  // Event feed HTTP API (best effort): the dsh webServer service exposes the
  // JSONL decision events to the browser half; without it events stay on disk.
  try {
    // Route admission is wired once, before the first registration: every
    // guardedRegister() call after this point reads these capabilities. The
    // `connection` service is probed through fallbackGet and deliberately NOT
    // added to `inject` - making it a hard dependency would refuse to load the
    // whole plugin on hosts that do not ship it (and the plugin is useful
    // without the HTTP routes). Absent service => the guard falls back to the
    // host-declared `auth` policy, then to the cookie fence.
    configureRouteGuard({ connection: fallbackGet('connection') as GuardConnection | undefined })
    const webServerCandidate = (injected.webServer ?? fallbackGet('webServer')) as { register?: unknown } | undefined
    const webServer = webServerCandidate !== null && typeof webServerCandidate === 'object' && typeof webServerCandidate.register === 'function'
      ? webServerCandidate as unknown as WebServerLike
      : undefined
    if (webServer === undefined) {
      // Loud but non-fatal: everything else keeps working without the HTTP routes.
      console.warn('[dsh-perm-gate] webServer service unavailable — events/learning/health/receiver routes not registered')
    }
    if (webServer !== undefined && runtime.eventLog !== undefined) {
      const offEvents = registerEventsRoute(webServer, runtime.eventLog)
      if (offEvents !== undefined) ctx.effect(() => () => { offEvents() }, 'dsh-perm-gate: events route')
    }
    // Review-page plane (diff / revert / snapshot stats / snapshot clear): the
    // approval-history view's file chips and snapshot bar drive these.
    if (webServer !== undefined && runtime.eventLog !== undefined && runtime.snapshotDir !== undefined) {
      const offs = registerReviewRoutes(webServer, {
        log: runtime.eventLog,
        snapshotsDir: runtime.snapshotDir,
        send: buildSessionSender(fallbackGet),
      })
      for (const off of offs) {
        ctx.effect(() => () => { off() }, 'dsh-perm-gate: review route')
      }
    }
    if (webServer !== undefined) {
      const offLearning = registerLearningRoute(webServer, {
        snapshot: () => runtime.learningSnapshot(),
        threshold: () => runtime.learningThreshold(),
        reset: (key, fp) => { runtime.learningReset(key, fp) },
      })
      if (offLearning !== undefined) ctx.effect(() => () => { offLearning() }, 'dsh-perm-gate: learning route')
      const offHealth = registerHealthRoute(webServer, { check: () => runtime.healthCheck() })
      if (offHealth !== undefined) ctx.effect(() => () => { offHealth() }, 'dsh-perm-gate: health route')
      // T12: 设置数据桥（client 卡在 settingsScope 不解析的线上由此取数/写回）
      for (const offBridge of registerSettingsBridgeRoutes(webServer, () => settingsRef.svc, ENTRY_ID)) {
        ctx.effect(() => () => { offBridge() }, 'dsh-perm-gate: settings bridge route')
      }
      // Network diagnostics: mode, bind, port, proxy liveness, env injection,
      // block counters and recent blocks. Read-only.
      const offNetwork = registerNetworkRoute(webServer, {
        snapshot: () => networkRefs.snapshot?.() ?? { enabled: false, proxyActive: false },
      })
      if (offNetwork !== undefined) ctx.effect(() => () => { offNetwork() }, 'dsh-perm-gate: network route')
      // Rule test (dry-run): evaluate one would-be call against the ruleset the
      // gate currently has loaded, and report both the effective verdict and the
      // rule layer's own answer. Read-only — the route has no write form, so
      // testing a rule can never change it. It runs against the LIVE runtime
      // rather than a fresh one so the panel tests the rules in force, not a
      // re-derivation of them (a fresh runtime would also re-resolve the chain
      // from a different root and could silently answer about a different file).
      const offDryRun = registerDryRunRoute(webServer, {
        run: (request) =>
          runDryRun(
            {
              tool: request.tool,
              args: request.args,
              ...(request.permissive !== undefined ? { permissive: request.permissive } : {}),
            },
            runtime,
          ),
      })
      if (offDryRun !== undefined) ctx.effect(() => () => { offDryRun() }, 'dsh-perm-gate: dry-run route')
      // Permissions view: prefer the entry's `rules` config field when it
      // carries a real configuration; fall back to the rules file.
      const offRules = registerRulesRoute(webServer, {
        view: () => {
          const settingsDoc = readRulesDocument()
          return settingsDoc !== undefined
            ? readRulesViewFromSettings(settingsDoc)
            : readRulesView(rulesFilePath)
        },
      })
      if (offRules !== undefined) ctx.effect(() => () => { offRules() }, 'dsh-perm-gate: rules route')
      // cred-family ladder: GET renders the per-family rungs, POST applies one rung
      // (rules row + credWriteExemptFamilies travel together — one update, no half-state).
      const offCred = registerCredRoute(webServer, {
        read: () => {
          const c = current() as unknown as { credWriteExemptFamilies?: unknown }
          return {
            doc: readRulesDocument() ?? readVolatileValue(config.rules),
            exempt: Array.isArray(c.credWriteExemptFamilies)
              ? c.credWriteExemptFamilies.filter((f): f is string => typeof f === 'string')
              : [],
          }
        },
        persist: async (doc, exempt) => {
          const svc = settingsRef.svc
          if (svc === undefined) throw new Error('settings service unavailable')
          await svc.update(ENTRY_ID, { rules: doc, credWriteExemptFamilies: [...exempt] })
        },
      })
      if (offCred !== undefined) ctx.effect(() => () => { offCred() }, 'dsh-perm-gate: cred route')
      // Receiver projection for the settings card (provider/model catalog is
      // potentially slow to enumerate — cached briefly).
      let receiverCache: { at: number; info: unknown } | null = null
      const offReceiver = registerReceiverRoute(webServer, {
        info: async () => {
          const now = Date.now()
          if (receiverCache !== null && now - receiverCache.at < 60_000) return receiverCache.info
          const c = current()
          const info = await buildReceiverInfo({
            source: c.classifierSource === 'host' ? 'host' : 'custom',
            llm: llmService as typeof hostLlm & {
              listProviders?: () => readonly { id: string; name: string }[]
              listModels?: (id: string) => Promise<readonly { id: string; name: string }[]>
              listConfigurableProviders?: () => readonly { provider: string; settingsNs: string }[]
              discoverModels?: (settingsNs: string, request: { provider?: string }) => Promise<readonly { id: string; name?: string }[]>
            } | undefined,
            currentSelection: () => {
              try {
                return (hostModelService as { currentSelection?: () => { provider?: unknown; model?: unknown } } | undefined)?.currentSelection?.()
              } catch {
                return undefined
              }
            },
            overrideProvider: typeof c.classifierProvider === 'string' ? c.classifierProvider : '',
            overrideModel: typeof c.classifierModel === 'string' ? c.classifierModel : '',
            customModel: typeof c.classifierModel === 'string' ? c.classifierModel : '',
          })
          receiverCache = { at: now, info }
          return info
        },
      })
      if (offReceiver !== undefined) ctx.effect(() => () => { offReceiver() }, 'dsh-perm-gate: receiver route')
    }
  } catch {
    // webServer unavailable: the feed remains disk-only, sediment is view-only in files
  }

  // Block feedback: when a call is blocked (YOLO / mechanical / degraded-review block
  // **or** a deterministic deny in any mode), the gate hands the main LLM a
  // `工具审核意见` note telling it why, which rule fired and what to do instead.
  //
  // The note is context the gate injects, not something the person typed:
  // `buildBlockNoteSender` uses `agent.inject` (next-step band, no driver wake) and
  // stamps its own `source.kind`, so it lands beside the refused tool result at the
  // next pre-step, never in the next-turn queue the user's own input waits in, and
  // never claims to be a human message in the waiting area.
  // Best-effort; a failed delivery never un-blocks.
  const blockSender = buildBlockNoteSender(fallbackGet)
  const blockedSubject = (exec: ToolExecutionLike): string => {
    const args = exec.arguments ?? {}
    const cmd = (typeof exec.commandText === 'string' && exec.commandText !== ''
      ? exec.commandText
      : (typeof args.command === 'string' ? args.command : undefined))
    if (cmd !== undefined) return redactCommandText(cmd)
    const p = ['file_path', 'path', 'cwd', 'workdir'].map((k) => args[k]).find((v) => typeof v === 'string')
    return `${exec.name}${typeof p === 'string' ? ': ' + p : ''}`
  }
  const blockFeedback = (exec: ToolExecutionLike, decision: PreToolDecisionLike): void => {
    const sessionId = (typeof exec.sessionId === 'string' && exec.sessionId !== ''
      ? exec.sessionId
      : (exec.agent?.sessionId ?? exec.agent?.session?.id) ?? '')
    if (sessionId === '') return
    const { text } = composeReviewOpinion({ command: blockedSubject(exec), reason: decision.reason, locale: 'zh' })
    void blockSender(sessionId, `工具审核意见: "${text}"`).catch(() => {
      // no delivery channel — the block still stands, the LLM just gets no note.
    })
  }

  const listener = makePreExecuteListener(runtime, blockFeedback)
  // `tools/pre-execute` / `tools/result` / `approval/request` are service events,
  // not part of cordis core's typed `Events`, so they are registered through the
  // string overload.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const host = ctx as unknown as { on(name: string, listener: (...args: any[]) => any): unknown }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  host.on('tools/pre-execute', listener as (...args: any[]) => any)
  // Fallback terminal-answer channel: settle the ask from the call's result,
  // and settle a pending learning candidate (a result for one means the human
  // approved it and it executed — one confirmation).
  host.on('tools/result', ((exec: ToolExecutionLike, result: ToolResultLike) => {
    // The call settled: it is no longer in flight, so a later connection must
    // not be attributed to it.
    runtime.endShellExecution(exec)
    runtime.settleExecution(exec, result)
  }) as never)

  // Approval channel: answer an escalation the gate already cleared, and settle
  // the outcome of an ask the gate did raise. Registered `prepend` so it sits at
  // the head of the `approval/request` waterfall, ahead of the remote bridge that
  // renders the browser prompt (`packages/api/remotes` registers a plain `ctx.on`).
  // A listener behind that bridge could only ever record a prompt that was already
  // shown. The `'never'` policy is unaffected: `ApprovalService.decide` resolves it
  // before dispatching, so this gate is never consulted, and a rogue return value is
  // normalized to `'unavailable'` by the service.
  //
  // This listener MUST return `next()`'s value unchanged when it does not answer —
  // a throw is normalized to `unavailable`, i.e. a rejection on the human's behalf.
  // Requests we never tracked (other agents, other sources) are ignored.
  const approvalAware = ctx as unknown as {
    inject(deps: readonly string[], fn: (actx: EventContextLike) => void): void
  }
  approvalAware.inject(['approval'], (actx) => {
    // Capture the live service: the gate reads `effectivePolicy` per call to
    // learn whether an ask can reach a human (`approval: never` cannot).
    approvalService = (actx as { approval?: typeof approvalService }).approval
    const off = actx.on('approval/request', makeApprovalAnswerer(runtime), { prepend: true })
    actx.effect(() => () => {
      off()
      approvalService = undefined
    }, 'dsh-perm-gate: approval answerer')
  })

  // ─── Network proxy (Phase 2, T2.12 + rebind) ────────────────────────
  // T2.10 escape hatch: default OFF. The network proxy is opt-in — enabling
  // it binds a loopback port and rewrites proxy env vars, so it must never
  // be turned on implicitly.
  //
  // The lifecycle lives in NetworkLifecycle: one persistent teardown effect,
  // serialized (re)binds, and a diagnostics snapshot. A settings change calls
  // rebind(), so the card's switches take effect without a plugin reload.
  const readNetworkConfig = (): NetworkConfigSnapshot => {
    const live = current() as Record<string, unknown>
    const str = (key: string, fallback: string): string =>
      typeof live[key] === 'string' && live[key] !== '' ? live[key] as string : fallback
    const num = (key: string, fallback: number): number =>
      typeof live[key] === 'number' ? live[key] as number : fallback
    const bool = (key: string, fallback: boolean): boolean =>
      typeof live[key] === 'boolean' ? live[key] as boolean : fallback
    return {
      enabled: bool('networkEnabled', false),
      mode: str('networkMode', 'whitelist') as 'deny-all' | 'whitelist' | 'allow-all',
      unlisted: str('networkUnlisted', 'ask') as 'ask' | 'deny',
      unattributed: str('networkUnattributed', 'allow') as 'allow' | 'deny',
      loopback: str('networkLoopback', 'allow') as 'allow' | 'policy',
      bind: str('networkBind', '127.0.0.1'),
      port: num('networkPort', 0),
      noProxy: str('networkNoProxy', 'clear') as 'clear' | 'preserve',
      injectEnv: bool('networkInjectEnv', true),
      askTimeoutMs: num('networkAskTimeoutMs', 120_000),
    }
  }
  const networkLogger: { warn(message: string): void; info?(message: string): void } =
    ctxLogger !== undefined ? ctxLogger : { warn: (msg: string) => console.warn(msg) }
  const networkLifecycle = new NetworkLifecycle({
    effect: (disposeFactory, label) => { ctx.effect(disposeFactory, label) },
    readConfig: readNetworkConfig,
    decide: (target: NetworkTarget) => {
      const cfg = readNetworkConfig()
      return decideNetworkTarget(runtime.compiledRuleset, target, {
        mode: cfg.mode,
        unlisted: cfg.unlisted,
        loopback: cfg.loopback,
        // Attribution decides whether this connection is a shell subprocess
        // (the gate's business) or DSH's own client (left alone by default).
        attributed: runtime.currentAttribution() !== undefined,
        unattributed: cfg.unattributed,
      })
    },
    attribution: () => runtime.currentAttribution(),
    // An `ask` verdict escalates to the interactive approval seam, raised on
    // behalf of the shell command that opened the connection. A `deny` verdict
    // never reaches here — approval widens reach but cannot override a rule.
    escalate: async (target: NetworkTarget, decision) => {
      const where = `${target.scheme ?? 'https'}://${target.host}${target.port !== undefined ? `:${target.port}` : ''}`
      const why = decision.matched && decision.ruleIndex !== undefined
        ? `rule #${decision.ruleIndex + 1} asks about it`
        : `${decision.mode} mode has no allow rule for it`
      return runtime.askNetwork(
        target,
        `a shell subprocess wants to reach ${where} — ${why}. Approve to let this command use the network for this target.`,
        readNetworkConfig().askTimeoutMs,
      )
    },
    logger: networkLogger,
  })
  // Never awaited at apply(): a slow or failing bind must not block plugin
  // load. attach() degrades to "no proxy" internally.
  void networkLifecycle.attach().catch((error: unknown) => {
    loggerWarn(`[dsh-perm-gate] network proxy attach failed: ${String(error)}`)
  })
  // Resolve the forward reference and seed the change-detection key from the
  // config actually applied, so the first UI edit is compared against it.
  networkRefs.rebind = () => {
    void networkLifecycle.rebind().catch((error: unknown) => {
      loggerWarn(`[dsh-perm-gate] network proxy rebind failed: ${String(error)}`)
    })
  }
  networkRefs.snapshot = () => networkLifecycle.snapshot()
  if (networkRefs.appliedKey === undefined) networkRefs.appliedKey = networkKeyOf(current())

  // ─── AppContainer sandbox (goal 2, Windows) ─────────────────────────
  // The gate-aware rewrite hook: an ALLOWED shell call is rewritten into the
  // launcher invocation (or denied, fail-closed). Settings are read per call
  // so the card's switches apply without a reload; the controller memoizes
  // the launcher compile + loopback exemption.
  const readSandboxSettings = (): SandboxSettings => {
    const live = current() as Record<string, unknown>
    const str = (key: string, fallback: string): string =>
      typeof live[key] === 'string' && live[key] !== '' ? live[key] as string : fallback
    const bool = (key: string, fallback: boolean): boolean =>
      typeof live[key] === 'boolean' ? live[key] as boolean : fallback
    return {
      enabled: bool('sandboxEnabled', false),
      mode: str('sandboxMode', 'workspace-write') as SandboxSettings['mode'],
      proxy: str('sandboxProxy', ''),
      loopback: str('sandboxLoopback', 'exempt') as SandboxSettings['loopback'],
    }
  }
  const sandboxController = new SandboxController({
    cwdRoot: () => process.cwd(),
    builtinProxyPort: () => {
      try {
        const snap = networkLifecycle.snapshot() as { proxyActive?: boolean; port?: number }
        return snap.proxyActive === true && typeof snap.port === 'number' ? snap.port : undefined
      } catch {
        return undefined
      }
    },
    log: (message: string) => loggerWarn(message),
  })
  runtime.setSandboxHook((exec) => sandboxController.wrap(readSandboxSettings(), exec))
  // The sandbox is Windows-only: on any other platform an enabled switch is a
  // misconfiguration — warn once and treat it as off (wrap() also guards).
  if (readSandboxSettings().enabled && process.platform !== 'win32') {
    loggerWarn('[dsh-perm-gate] sandbox: sandboxEnabled is set but this host is not Windows — the AppContainer sandbox stays OFF')
  }
  ctx.effect(() => () => { void sandboxController.dispose() }, 'dsh-perm-gate: sandbox scratch cleanup')
  // ─── Hot reload watcher (Phase 3, T3.6) ────────────────────────────
  const watchEnabled = typeof config.watch === 'boolean' ? config.watch : true
  if (watchEnabled) {
    const watchDebounceMs = typeof config.watchDebounceMs === 'number' ? config.watchDebounceMs : 300
    const ruleWatcher = new RuleWatcher({
      debounceMs: watchDebounceMs,
      logger: { warn: (msg: string) => console.warn(msg) },
    })
    // Watch the effective rules file for the current workspace.
    const rulesFile = resolveRulesFile(
      typeof config.rulesFile === 'string' ? config.rulesFile : undefined,
      dataDir,
    )
    const cwd = typeof config.cwd === 'string' ? config.cwd : process.cwd()
    ruleWatcher.watch(cwd, [rulesFile], () => {
      runtime.reload()
    })
    ctx.effect(() => () => {
      ruleWatcher.closeAll()
    }, 'dsh-perm-gate: rule watcher')
  }

  // ── dsh-tui 终端面：`/gate` ────────────────────────────────────────
  // TUI 下 history 卡片/规则页不执行，审批只显示 toolName 一行——无法回答
  // 「为什么被拦」。命令面复用与面板同一条路径：规则视图 + 干跑（不执行）。
  ;(ctx as unknown as {
    inject?: (deps: string[], cb: (scope: Context) => void) => void
  }).inject?.(['commands'], (scope) => {
    registerGateCommand(scope, {
      rules: () => {
        const settingsDoc = readRulesDocument()
        return (settingsDoc !== undefined
          ? readRulesViewFromSettings(settingsDoc)
          : readRulesView(rulesFilePath)) as unknown as GateRulesView
      },
      evaluate: (command) => runDryRun({ tool: 'bash', args: { command } } as never, runtime) as unknown as GateVerdict,
      // 审计环：宿主把每次判定/审批写进 MemoryAuditMirror，这里只读最后 N 条。
      history: (limit) => ((runtime.auditEntries ?? []) as ReadonlyArray<{
        at: number; tool: string; outcome: string; reason: string
      }>).slice(-limit).reverse().map((entry) => ({
        at: entry.at,
        tool: entry.tool,
        decision: entry.outcome,
        reason: entry.reason,
      })),
      // 会话级授权：运行时新增的只读清单（工具/到期/剩余次数）。
      grants: () => runtime.listGrants(),
    })
  })

  return runtime
}
