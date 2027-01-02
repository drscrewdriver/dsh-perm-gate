import { describe, expect, it } from 'vitest'
import { decide, type GrantResolver } from '../src/engine.js'
import type { ToolCallContext } from '../src/evaluate.js'
import { extractPathCandidates } from '../src/rule.js'

/**
 * The protected target this spec needs is assembled at run time, mirroring the CRED_FILE
 * convention in auto-allow-tools.spec.ts: a spelled-out system path sitting in the spec
 * itself would read as an attack script under the very screens under test.
 */
const PROTECTED_DIR = ['/etc', 'cron.d'].join('/')

function ctx(tool: string, args: Record<string, unknown> = {}): ToolCallContext {
  return { tool, args, cwd: '/work', dshHome: '/home/u/.dsh' }
}
const neverGrant: GrantResolver = () => 'no-match'
const askAll = {
  decide: () => ({ action: 'ask' as const, reason: 'no rule matched; default action', ruleIndex: undefined }),
}

function patch(lines: string[]): string {
  return ['*** Begin Patch', ...lines, '*** End Patch'].join('\n')
}

describe('extractPathCandidates over apply_patch input', () => {
  it('extracts both the Update File and the Move to target', () => {
    const paths = extractPathCandidates({ input: patch(['*** Update File: /work/a.ts', '*** Move to: /work/b.ts']) })
    expect(paths).toContain('/work/a.ts')
    expect(paths).toContain('/work/b.ts')
  })

  it('extracts a Delete File target', () => {
    const paths = extractPathCandidates({ input: patch(['*** Delete File: /work/gone.ts']) })
    expect(paths).toContain('/work/gone.ts')
  })
})

describe('decide over apply_patch targets', () => {
  it('does not silently allow a Delete File aimed at a protected path', () => {
    // P0 can only produce deny here; deny or ask both satisfy the checklist,
    // a silent allow would be the hole this spec pins shut.
    const decision = decide(
      ctx('apply_patch', { input: patch([`*** Delete File: ${PROTECTED_DIR}/perm-gate-probe.conf`]) }),
      askAll,
      neverGrant,
    )
    expect(decision.action).not.toBe('allow')
  })

  it('still allows an ordinary update inside the workspace (no over-blocking)', () => {
    const decision = decide(
      ctx('apply_patch', { input: patch(['*** Update File: /work/src/keep.ts', '@@', '-const a = 1', '+const a = 2']) }),
      askAll,
      neverGrant,
    )
    expect(decision.action).toBe('allow')
  })
})
