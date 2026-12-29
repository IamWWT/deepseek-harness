import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { mountWorkingDirectoryFixture } from './working-directory-fixture.ts'
import { TestSessionQuery } from './test-session-query.ts'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { createTestAgent, mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import * as SubagentSpawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import { type ContentBlock, type LlmAdapter } from '@deepseek-ai/dsh-llm'
import { brandString } from '@deepseek-ai/dsh-brand'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import SubagentRuntime, { SubagentError, SubagentTotalLimitError } from '../src/index.ts'
import { subagentManager } from './manager-internals.ts'
import { establishExternalCatalogChild } from '../src/catalog.ts'

// Each persistence-backed temp root cleans up by closing its handle before
// removing the directory: Windows rmSync over a dir holding a still-open handle
// fails with EPERM.
const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  const errors: unknown[] = []
  for (const cleanup of cleanups.splice(0)) {
    try { await cleanup() } catch (error) { errors.push(error) }
  }
  if (errors.length === 1) throw errors[0]
  if (errors.length > 1) throw new AggregateError(errors, 'temp-root cleanup failed')
})

/** Boot the continuable stack: loop, persistence, session query, the spawn provider, and subagents. */
async function setup(adapter: LlmAdapter, options: { maxTotalDescendants?: number; maxTreeDescendants?: number } = {}) {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  const root = mkdtempSync(join(tmpdir(), 'dsh-subagent-total-'))
  const persistenceFiber = await ctx.plugin(JsonlSessionPersistence, { root })
  cleanups.push(async () => {
    await persistenceFiber.dispose()
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })
  await ctx.plugin(AgentLoop)
  await ctx.plugin(TestSessionQuery)
  await mountWorkingDirectoryFixture(ctx)
  if (ctx.get('sessionProjections') === undefined) await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SubagentRuntime, options)
  await ctx.plugin(SubagentSpawn, { providerName: 'spawn' })
  ctx.llm.registerAdapter(['mock'], adapter)
  const parent = await createTestAgent(ctx, brandString<SessionId>('parent'), { provider: 'mock', model: 'mock' })
  return { ctx, parent }
}

const testSignal = new AbortController().signal

function startSpec(parent: Agent) {
  return {
    provider: 'spawn',
    label: 'child task',
    prompt: [{ type: 'text' as const, text: 'child task' }],
    parent,
    signal: testSignal,
    delivery: 'parent' as const,
  }
}

/** Refuse parent turns so only the test's explicit delegations run. */
function parkParent(ctx: Context, parent: Agent): void {
  ctx.on('agent/pre-step', async ({ agent: subject }, next) => {
    if (subject !== parent) return next()
    return { kind: 'reject' as const }
  })
}

/** Wait until a child has settled and left the Agent registry. */
async function waitNoActivation(ctx: Context, childId: SessionId): Promise<void> {
  await vi.waitFor(() => {
    expect(ctx.agents.get(childId)).toBeUndefined()
  }, { timeout: 5_000 })
}

/** Deliver to a settled child, which restores it instead of reusing a residency. */
function queuePrompt(ctx: Context, childId: SessionId, content: ContentBlock[]) {
  return subagentManager(ctx).deliverPrompt(childId, content, {
    delivery: 'queue', source: { kind: 'user' }, signal: testSignal,
  })
}

function message(text: string): ContentBlock[] {
  return [{ type: 'text', text }]
}

describe('subagent cumulative admission limit', () => {
  it('keeps a settled child counted while maxChildren releases its live slot', async () => {
    // maxChildren alone frees the slot once the child settles.
    const live = await setup(new MockAdapter([textResponse('done'), textResponse('done')]))
    parkParent(live.ctx, live.parent)
    try {
      const first = await live.ctx.subagents.startActivation({ ...startSpec(live.parent), maxChildren: 1 })
      await waitNoActivation(live.ctx, first.childId)
      expect(live.ctx.subagents.capacityOf(live.parent)).toEqual({ running: 0, limit: 8 })
      // No cap is set, so the budget reports the count without a limit key.
      expect(live.ctx.subagents.budgetOf(live.parent)).toEqual({ created: 1 })
      const second = await live.ctx.subagents.startActivation({ ...startSpec(live.parent), maxChildren: 1 })
      await waitNoActivation(live.ctx, second.childId)
    } finally {
      await live.ctx.fiber.dispose()
    }

    // The cumulative cap keeps the settled child against the same live budget.
    const total = await setup(new MockAdapter([textResponse('done')]), { maxTotalDescendants: 1 })
    parkParent(total.ctx, total.parent)
    try {
      const first = await total.ctx.subagents.startActivation({ ...startSpec(total.parent), maxChildren: 1 })
      await waitNoActivation(total.ctx, first.childId)
      expect(total.ctx.subagents.capacityOf(total.parent)).toEqual({ running: 0, limit: 8 })
      // The observation side of the gate: one child admitted, cap one, and the
      // settled child still counts — which is why the next create is refused.
      expect(total.ctx.subagents.budgetOf(total.parent)).toEqual({ created: 1, totalLimit: 1 })
      await expect(total.ctx.subagents.startActivation({ ...startSpec(total.parent), maxChildren: 1 }))
        .rejects.toMatchObject({ code: 'TOTAL_LIMIT', parent: total.parent.id, current: 1, limit: 1 })
    } finally {
      await total.ctx.fiber.dispose()
    }
  })

  it('rejects a delegation past the cumulative cap with its own error type', async () => {
    const { ctx, parent } = await setup(new MockAdapter([textResponse('done')]), { maxTotalDescendants: 1 })
    parkParent(ctx, parent)
    try {
      const first = await ctx.subagents.startActivation(startSpec(parent))
      await waitNoActivation(ctx, first.childId)
      const rejection = await ctx.subagents.startActivation(startSpec(parent))
        .then(() => undefined, (error: unknown) => error as SubagentError)
      expect(rejection).toBeInstanceOf(SubagentTotalLimitError)
      expect(rejection).toMatchObject({ code: 'TOTAL_LIMIT', parent: parent.id, current: 1, limit: 1 })
      expect(rejection?.message).toBe(
        'subagent total 2 exceeds maxTotalDescendants 1: at most 1 direct children'
        + ' per parent, including settled children. Continue an existing child instead of creating one.',
      )
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('leaves cumulative admission unlimited when maxTotalDescendants is absent', async () => {
    // One more child than the default maxActiveSubagents of 8, each settled
    // before the next starts, so only a cumulative cap could refuse the ninth.
    const { ctx, parent } = await setup(new MockAdapter(Array.from({ length: 9 }, () => textResponse('done'))))
    parkParent(ctx, parent)
    const childIds: SessionId[] = []
    try {
      for (let index = 0; index < 9; index += 1) {
        const child = await ctx.subagents.startActivation(startSpec(parent))
        childIds.push(child.childId)
        await waitNoActivation(ctx, child.childId)
      }
      expect(childIds).toHaveLength(9)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('continues or messages an occupied seat even when its creator is full', async () => {
    const { ctx, parent } = await setup(
      new MockAdapter([textResponse('done'), textResponse('continued'), textResponse('messaged')]),
      { maxTotalDescendants: 1 },
    )
    parkParent(ctx, parent)
    try {
      const child = await ctx.subagents.startActivation(startSpec(parent))
      await waitNoActivation(ctx, child.childId)
      await expect(queuePrompt(ctx, child.childId, message('continue'))).resolves.toBeDefined()
      await waitNoActivation(ctx, child.childId)
      await expect(ctx.subagents.sendMessage(parent, child.childId, message('next task'), { signal: testSignal }))
        .resolves.toBeDefined()
      await waitNoActivation(ctx, child.childId)
      expect(ctx.subagents.budgetOf(parent)).toEqual({ created: 1, totalLimit: 1 })
      await expect(ctx.subagents.startActivation(startSpec(parent))).rejects.toMatchObject({ code: 'TOTAL_LIMIT' })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('counts occupied seats found in a restored parent catalog before admitting new work', async () => {
    const { ctx, parent } = await setup(new MockAdapter([]), { maxTotalDescendants: 3, maxTreeDescendants: 1 })
    try {
      establishExternalCatalogChild(parent.session, brandString<SessionId>('past-child'), 'Previously allocated', 'past-child')
      await expect(ctx.subagents.startActivation(startSpec(parent)))
        .rejects.toMatchObject({ code: 'TOTAL_LIMIT', root: parent.id, current: 1, limit: 1 })
      expect(ctx.subagents.budgetOf(parent)).toEqual({ created: 1, totalLimit: 3, treeCreated: 1, treeLimit: 1 })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('counts three coordinator seats inside the nine-seat tree limit', async () => {
    const { ctx, parent } = await setup(
      new MockAdapter(['hang', 'hang', 'hang', ...Array.from({ length: 6 }, () => textResponse('done')), textResponse('reused')]),
      { maxTotalDescendants: 3 },
    )
    parkParent(ctx, parent)
    try {
      const coordinators: Agent[] = []
      for (let index = 0; index < 3; index++) {
        const child = await ctx.subagents.startActivation({ ...startSpec(parent), maxDepth: 2 })
        coordinators.push(ctx.agents.get(child.childId)!)
      }
      await expect(ctx.subagents.startActivation(startSpec(parent))).rejects.toMatchObject({
        code: 'TOTAL_LIMIT', parent: parent.id, current: 3, limit: 3,
      })
      const leaves: SessionId[] = []
      for (const coordinator of coordinators.slice(0, 2)) {
        for (let index = 0; index < 3; index++) {
          const leaf = await ctx.subagents.startActivation({ ...startSpec(coordinator), maxDepth: 2 })
          leaves.push(leaf.childId)
          await waitNoActivation(ctx, leaf.childId)
        }
        await expect(ctx.subagents.startActivation({ ...startSpec(coordinator), maxDepth: 2 }))
          .rejects.toMatchObject({ code: 'TOTAL_LIMIT', parent: coordinator.id, current: 3, limit: 3 })
      }
      await expect(ctx.subagents.startActivation({ ...startSpec(coordinators[2]!), maxDepth: 2 }))
        .rejects.toMatchObject({ code: 'TOTAL_LIMIT', root: parent.id, current: 9, limit: 9 })
      const leaf = leaves[0]!
      await expect(ctx.subagents.sendMessage(parent, leaf, message('continue this seat'), { signal: testSignal }))
        .resolves.toBeDefined()
      await waitNoActivation(ctx, leaf)
      expect(ctx.subagents.budgetOf(parent)).toMatchObject({ created: 3, treeCreated: 9 })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('admits a cold restoration while the creator is below its cumulative cap', async () => {
    const { ctx, parent } = await setup(
      new MockAdapter([textResponse('done'), textResponse('continued')]),
      { maxTotalDescendants: 2 },
    )
    parkParent(ctx, parent)
    try {
      const child = await ctx.subagents.startActivation(startSpec(parent))
      await waitNoActivation(ctx, child.childId)
      await expect(queuePrompt(ctx, child.childId, message('continue'))).resolves.toBeDefined()
      await waitNoActivation(ctx, child.childId)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])(
    'rejects invalid configured maxTotalDescendants %s',
    async (maxTotalDescendants) => {
      const ctx = new Context()
      try {
        await mountWorkingDirectoryFixture(ctx)
        await ctx.plugin(PersistedSessionDataService)
        if (ctx.get('sessionProjections') === undefined) await ctx.plugin(SessionProjectionRegistry)
        await expect(ctx.plugin(SubagentRuntime, { maxTotalDescendants })).rejects.toThrow()
      } finally {
        await ctx.fiber.dispose()
      }
    },
  )
})
