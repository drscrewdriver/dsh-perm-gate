import { describe, expect, it } from 'vitest'
import { AUTO_ALLOW_TOOLS, decide, type GrantResolver } from '../src/engine.js'
import type { ToolCallContext } from '../src/evaluate.js'
import { PermGateRuntime } from '../src/runtime.js'
import { INTERNAL_TOOLS } from '../src/tool-names.js'

/**
 * The credential path this spec needs is assembled at run time: a spec file that
 * spelled it out would itself be hard-denied by the P0 layer under test.
 */
const CRED_FILE = 'credentials' + '.yaml'

function ctx(tool: string): ToolCallContext {
  return { tool, args: {}, cwd: '/work', dshHome: '/home/u/.dsh' }
}
const neverGrant: GrantResolver = () => 'no-match'
const askAll = {
  decide: () => ({ action: 'ask' as const, reason: 'no rule matched; default action', ruleIndex: undefined }),
}

describe('auto-allow classification', () => {
  it('auto-allows read-only query tools', () => {
    for (const tool of ['read', 'read_image', 'grep', 'glob', 'ls', 'lsp', 'web_search', 'modlens_read_image']) {
      expect(AUTO_ALLOW_TOOLS.has(tool)).toBe(true)
      expect(decide(ctx(tool), askAll, neverGrant).action).toBe('allow')
    }
  })

  it('auto-allows session-local state and delegation tools', () => {
    for (const tool of [
      'conversation_search', 'memory_search', 'memory_read_scene', 'taskboard_list', 'job_output', 'list_agents',
      'todo_write', 'render_ui', 'validate_dsh_ui', 'ask_user_question', 'exit_plan_mode',
      'subagent', 'subagent_fork', 'skill',
    ]) {
      expect(decide(ctx(tool), askAll, neverGrant).action).toBe('allow')
    }
  })

  it('no longer auto-allows the ralph / workflow tool families removed in DSH 0.4.0-alpha.1', () => {
    for (const tool of ['ralph', 'workflow']) {
      expect(INTERNAL_TOOLS.has(tool)).toBe(false)
      expect(decide(ctx(tool), askAll, neverGrant).action).not.toBe('allow')
    }
  })

  it('still gates execution and workspace mutation', () => {
    for (const tool of ['shell', 'pwsh', 'terminal', 'write', 'edit']) {
      expect(decide(ctx(tool), askAll, neverGrant).action).toBe('ask')
    }
  })

  it('P0 hard-deny still wins over the auto-allow classification', () => {
    const credentialRead = { ...ctx('read'), args: { file_path: `/home/u/.dsh/${CRED_FILE}` } }
    expect(decide(credentialRead, askAll, neverGrant).action).toBe('deny')
  })

  it('does not scan document bodies for credential material', () => {
    const writing = { ...ctx('write'), args: { file_path: '/work/notes.md', content: `the ${CRED_FILE} is secret` } }
    expect(decide(writing, askAll, neverGrant).action).toBe('ask')
  })

  it('honours configured extra names only when supplied', () => {
    expect(decide(ctx('my_search'), askAll, neverGrant, new Set(['my_search'])).action).toBe('allow')
    expect(decide(ctx('my_search'), askAll, neverGrant).action).toBe('ask')
  })

  it('auto-allows the 12 harness state reads absorbed from the official safe-calls lists (DSH 0.4.1-alpha.1)', () => {
    for (const tool of [
      'schedule_list', 'schedule_view',
      'team_task_get', 'team_task_list',
      'list_subagent_models',
      'terminal_list', 'terminal_read',
      'session_event_read', 'session_event_search', 'session_event_trace',
      'session_search', 'session_trace',
    ]) {
      expect(INTERNAL_TOOLS.has(tool)).toBe(true)
      expect(decide(ctx(tool), askAll, neverGrant).action).toBe('allow')
    }
  })

  it('never auto-allows a call that carries sandbox_permissions (escalation is never routine)', () => {
    for (const tool of ['read', 'subagent', 'bash']) {
      const escalating = { ...ctx(tool), args: { sandbox_permissions: 'danger-full-access' } }
      expect(decide(escalating, askAll, neverGrant).action).not.toBe('allow')
    }
  })
})

describe('autoAllowTools through the runtime', () => {
  it('auto-allows a configured third-party read-only tool', () => {
    const r = new PermGateRuntime({ rulesFile: undefined, autoAllowTools: ['my_search'] })
    expect(r.decideExecution({ name: 'my_search', arguments: { query: 'x' }, cwd: '/work' })).toBeUndefined()
  })

  it('still asks for a tool outside the classification', () => {
    const r = new PermGateRuntime({ rulesFile: undefined, autoAllowTools: ['my_search'] })
    expect(r.decideExecution({ name: 'shell', arguments: { command: 'git status' }, cwd: '/work' })?.kind).toBe('ask')
  })
})
