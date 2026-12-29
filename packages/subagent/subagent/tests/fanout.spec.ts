import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { mountWorkingDirectoryFixture } from './working-directory-fixture.ts'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { liveConfig } from '../../../settings/settings/tests/live-config.ts'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { createTestAgent, mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import * as SubagentSpawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { brandString } from '@deepseek-ai/dsh-brand'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import SubagentRuntime, { SubagentError, SubagentFanoutError } from '../src/index.ts'
import { bindSubagentActivation, managerState, subagentManager } from './manager-internals.ts'

/** One scripted response that may wait on a caller-released gate before streaming. */
interface GatedEntry {
  chunks: StreamChunk[]
  gate?: Promise<undefined>
}

/** Adapter whose entries hold a model call open until the test releases it. */
class GatedAdapter extends LlmAdapter {
  constructor(private script: GatedEntry[]) {
    super()
  }

  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const entry = this.script.shift()
    if (!entry) throw new Error('GatedAdapter: script exhausted')
    if (entry.gate) await entry.gate
    for (const chunk of entry.chunks) {
      if (options.signal?.aborted) throw new Error('aborted')
      yield chunk
    }
  }
}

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

/** Boot the continuable stack: loop, persistence, the spawn provider, and subagents. */
async function setup(adapter: LlmAdapter, options: { maxActiveSubagents?: number } = {}) {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  const root = mkdtempSync(join(tmpdir(), 'dsh-subagent-fanout-'))
  const persistenceFiber = await ctx.plugin(JsonlSessionPersistence, { root })
  cleanups.push(async () => {
    await persistenceFiber.dispose()
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })
  await ctx.plugin(AgentLoop)
  await mountWorkingDirectoryFixture(ctx)
  if (ctx.get('sessionProjections') === undefined) await ctx.plugin(SessionProjectionRegistry)
  await liveConfig(ctx, SubagentRuntime,
    options.maxActiveSubagents === undefined ? {} : { maxActiveSubagents: options.maxActiveSubagents })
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

/** Scripted replies for up to `count` gated child turns. */
function gated(count: number, gate: Promise<undefined>): GatedEntry[] {
  return Array.from({ length: count }, () => ({ chunks: textResponse('done'), gate }))
}

describe('subagent fan-out budget', () => {
  it('admits exactly one of two delegations dispatched in the same turn when maxChildren is 1', async () => {
    const release = Promise.withResolvers<undefined>()
    const { ctx, parent } = await setup(new GatedAdapter(gated(2, release.promise)))
    parkParent(ctx, parent)
    try {
      const results = await Promise.allSettled([
        ctx.subagents.startActivation({ ...startSpec(parent), maxChildren: 1 }),
        ctx.subagents.startActivation({ ...startSpec(parent), maxChildren: 1 }),
      ])
      expect(results.map(result => result.status)).toEqual(['fulfilled', 'rejected'])
      const rejection = (results[1] as PromiseRejectedResult).reason as SubagentFanoutError
      expect(rejection).toBeInstanceOf(SubagentFanoutError)
      expect(rejection).toMatchObject({ code: 'FANOUT_LIMIT', parent: parent.id, current: 1, limit: 1 })
      expect(rejection.message).toBe(
        'subagent fan-out 2 exceeds maxChildren 1: at most 1 live direct children per parent '
        + '(the tree-wide maxActiveSubagents limit is a separate cap)',
      )
      // The refused delegation claimed nothing: one child is live, one slot.
      expect(managerState(ctx).resident.size).toBe(1)
      expect(ctx.subagents.capacityOf(parent)).toEqual({ running: 1, limit: 8 })
    } finally {
      release.resolve(undefined)
      await ctx.fiber.dispose()
    }
  })

  it('releases the slot as soon as the child settles, so a later delegation is admitted', async () => {
    const release = Promise.withResolvers<undefined>()
    const { ctx, parent } = await setup(new GatedAdapter(gated(2, release.promise)))
    parkParent(ctx, parent)
    try {
      const first = await ctx.subagents.startActivation({ ...startSpec(parent), maxChildren: 1 })
      await expect(ctx.subagents.startActivation({ ...startSpec(parent), maxChildren: 1 }))
        .rejects.toMatchObject({ code: 'FANOUT_LIMIT', current: 1, limit: 1 })
      release.resolve(undefined)
      await waitNoActivation(ctx, first.childId)
      expect(managerState(ctx).resident.size).toBe(0)
      const second = await ctx.subagents.startActivation({ ...startSpec(parent), maxChildren: 1 })
      expect(ctx.agents.get(second.childId)).toBeDefined()
      await waitNoActivation(ctx, second.childId)
    } finally {
      release.resolve(undefined)
      await ctx.fiber.dispose()
    }
  })

  it('leaves the shared tree capacity as the stricter limit when maxChildren is larger', async () => {
    const release = Promise.withResolvers<undefined>()
    const { ctx, parent } = await setup(new GatedAdapter(gated(3, release.promise)), { maxActiveSubagents: 2 })
    parkParent(ctx, parent)
    try {
      const started = [
        await ctx.subagents.startActivation({ ...startSpec(parent), maxChildren: 5 }),
        await ctx.subagents.startActivation({ ...startSpec(parent), maxChildren: 5 }),
      ]
      expect(ctx.subagents.capacityOf(parent)).toEqual({ running: 2, limit: 2 })
      // Fan-out (5) would admit a third child; the tree's own cap is what refuses it.
      await expect(ctx.subagents.startActivation({ ...startSpec(parent), maxChildren: 5 }))
        .rejects.toMatchObject({ code: 'ACTIVATION_LIMIT_REACHED' })
      // Both caps' refusals read side by side here, so one can never stand in for
      // the other: the same full tree answers the tree-wide cap with the active
      // child limit and a tighter fan-out with FANOUT_LIMIT, because the
      // per-parent gate is consulted before the tree pool is charged.
      await expect(ctx.subagents.startActivation({ ...startSpec(parent), maxChildren: 5 }))
        .rejects.toThrow('subagent limit reached (active child limit: 2)')
      const fanoutRefusal = await ctx.subagents.startActivation({ ...startSpec(parent), maxChildren: 1 })
        .then(() => undefined, (error: unknown) => error as SubagentError)
      expect(fanoutRefusal).toMatchObject({ code: 'FANOUT_LIMIT', current: 2, limit: 1 })
      expect(fanoutRefusal?.message).toBe(
        'subagent fan-out 3 exceeds maxChildren 1: at most 1 live direct children per parent '
        + '(the tree-wide maxActiveSubagents limit is a separate cap)',
      )
      release.resolve(undefined)
      await Promise.all(started.map(child => waitNoActivation(ctx, child.childId)))
    } finally {
      release.resolve(undefined)
      await ctx.fiber.dispose()
    }
  })

  it('leaves fan-out unlimited when maxChildren is absent', async () => {
    const release = Promise.withResolvers<undefined>()
    const { ctx, parent } = await setup(new GatedAdapter(gated(4, release.promise)))
    parkParent(ctx, parent)
    try {
      const started = await Promise.all(
        Array.from({ length: 4 }, () => ctx.subagents.startActivation(startSpec(parent))),
      )
      expect(started).toHaveLength(4)
      expect(ctx.subagents.capacityOf(parent)).toEqual({ running: 4, limit: 8 })
      release.resolve(undefined)
      await Promise.all(started.map(child => waitNoActivation(ctx, child.childId)))
    } finally {
      release.resolve(undefined)
      await ctx.fiber.dispose()
    }
  })

  it('counts a child once while its own startup is still claimed', async () => {
    // A claimed startup whose child already joined residency is one live child,
    // not two: counting the claim as well would spend a second slot and refuse a
    // legitimate sibling.
    const { ctx, parent } = await setup(new MockAdapter([textResponse('unused')]))
    const manager = subagentManager(ctx)
    const settled = Promise.withResolvers<undefined>()
    try {
      const child = (await ctx.agents.create({ sessionId: brandString<SessionId>('fanout-claimed-child') })).agent
      bindSubagentActivation(ctx, child, parent, [parent.id])
      const claim = {
        root: parent,
        parent,
        maxChildren: 2,
        published: false,
        settled: settled.promise,
        controller: new AbortController(),
      }
      manager['materializations'].add(claim)
      // Before publication the claim is a second, still starting child.
      expect(manager['liveChildrenOf'](parent)).toBe(2)
      claim.published = true
      // After publication the residency owns it and the claim stops counting.
      expect(manager['liveChildrenOf'](parent)).toBe(1)
      manager['materializations'].delete(claim)
    } finally {
      // Teardown joins every claimed startup, so the fixture must settle.
      settled.resolve(undefined)
      await ctx.fiber.dispose()
    }
  })

  it.each([-1, 1.5, Number.NaN])('rejects maxChildren=%s at the service boundary', async (maxChildren) => {
    const { ctx, parent } = await setup(new MockAdapter([textResponse('unused')]))
    try {
      await expect(ctx.subagents.startActivation({ ...startSpec(parent), maxChildren }))
        .rejects.toThrow('subagent maxChildren must be a non-negative safe integer')
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
