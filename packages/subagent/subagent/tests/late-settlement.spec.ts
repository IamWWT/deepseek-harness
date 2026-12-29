import { mountWorkingDirectoryFixture } from './working-directory-fixture.ts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import type { SubagentOrphanedSettlement } from '../src/index.ts'
import SubagentRuntime from '../src/index.ts'
import { requireLocalActivation } from '../src/activation.ts'
import { bindSubagentActivation, managerState, subagentManager } from './manager-internals.ts'
import { TestSessionQuery } from './test-session-query.ts'

/**
 * Deterministic late-settlement coverage. Every test owns its full stack: the
 * contexts and temp roots created here are recorded and torndown by the hooks
 * below, so a single-file run and a whole-package run take exactly the same
 * path and no test depends on state another test happened to leave behind.
 *
 * Nothing waits on a timer or polls: a child's settle is observed through its
 * `activation.result` or its `subagent/end` lifecycle edge, both of which the
 * manager publishes during the settle it drives.
 */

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

/** Everything one test created, released by the hooks regardless of how it ends. */
const owned: Array<() => Promise<void>> = []

beforeEach(() => {
  // A previous test leaking its stack would make this file order-dependent again.
  if (owned.length > 0) throw new Error('late-settlement: a previous test left its stack behind')
})

afterEach(async () => {
  const errors: unknown[] = []
  // Lifecycle order reversed: the bus context goes down last, after the
  // persistence fiber and the temp root that backed it.
  for (const cleanup of owned.splice(0).reverse()) {
    try { await cleanup() } catch (error) { errors.push(error) }
  }
  if (errors.length === 1) throw errors[0]
  if (errors.length > 1) throw new AggregateError(errors, 'temp-root cleanup failed')
})

/** Boot the local activation stack and return the parked tree root. */
async function setup(adapter: LlmAdapter) {
  const ctx = new Context()
  owned.push(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  const root = mkdtempSync(join(tmpdir(), 'dsh-late-settlement-'))
  owned.push(async () => { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) })
  const persistenceFiber = await ctx.plugin(JsonlSessionPersistence, { root })
  owned.push(() => persistenceFiber.dispose())
  await ctx.plugin(AgentLoop)
  await mountWorkingDirectoryFixture(ctx)
  await ctx.plugin(TestSessionQuery)
  if (ctx.get('sessionProjections') === undefined) await ctx.plugin(SessionProjectionRegistry)
  await liveConfig(ctx, SubagentRuntime, {})
  await ctx.plugin(SubagentSpawn, { providerName: 'spawn' })
  ctx.llm.registerAdapter(['mock'], adapter)
  const l1 = await createTestAgent(ctx, brandString<SessionId>('l1'), { provider: 'mock', model: 'mock' })
  park(ctx, l1)
  return { ctx, l1 }
}

const testSignal = new AbortController().signal

/** Refuse the root's turns so only explicit delegations run. */
function park(ctx: Context, agent: Agent): void {
  ctx.on('agent/pre-step', async ({ agent: subject }, next) => {
    if (subject !== agent) return next()
    return { kind: 'reject' as const }
  })
}

/** One parent-delivered local delegation request. */
function spec(parent: Agent, text: string) {
  return {
    provider: 'spawn',
    label: text,
    parent,
    signal: testSignal,
    delivery: 'parent' as const,
    prompt: [{ type: 'text' as const, text }],
  }
}

/** Flatten one delivered user message to its text blocks. */
function noticeText(message: { content: readonly { type: string; text?: string }[] }): string {
  return message.content.map(block => block.text ?? '').join(' ')
}

/** Record every settlement notice an agent is woken with, keeping its text. */
function watchMessages(agent: Agent): string[] {
  const seen: string[] = []
  const followup = agent.followup.bind(agent)
  const steer = agent.steer.bind(agent)
  agent.followup = (message) => {
    seen.push(noticeText(message))
    followup(message)
  }
  agent.steer = (message) => {
    seen.push(noticeText(message))
    steer(message)
  }
  return seen
}

/**
 * Resolve on one child's lifecycle end edge. The manager publishes it inside
 * `finishDisposal` after `resident.delete` and after the parent notice, so it is
 * both the settle signal and proof the child no longer answers ancestor walks.
 * @param ctx - runtime publishing the lifecycle edges.
 * @param childId - the child whose settle to observe.
 * @returns the end-edge info for that child.
 */
function settled(ctx: Context, childId: SessionId): Promise<unknown> {
  return new Promise((resolve) => {
    const off = ctx.on('subagent/end', (info) => {
      if (info.id !== childId) return
      off()
      resolve(info)
    })
  })
}

/** Continue one resident child through the manager's send_message delivery path. */
function continueChild(ctx: Context, childId: SessionId, text: string) {
  return subagentManager(ctx).deliverPrompt(childId, [{ type: 'text', text }], {
    delivery: 'queue',
    source: { kind: 'user' },
    signal: testSignal,
  })
}

describe('late subagent settlement', () => {
  it('relays a grandchild result that arrives after its parent settled', async () => {
    const gateParent = Promise.withResolvers<undefined>()
    const gateChild = Promise.withResolvers<undefined>()
    const { ctx, l1 } = await setup(new GatedAdapter([
      { chunks: textResponse('parent conclusion'), gate: gateParent.promise },
      { chunks: textResponse('child later conclusion'), gate: gateChild.promise },
    ]))
    const notices = watchMessages(l1)
    const l2 = await ctx.subagents.startActivation(spec(l1, 'l2 task'))
    const l2Agent = ctx.agents.get(l2.childId)!
    const l3 = await ctx.subagents.startActivation(spec(l2Agent, 'l3 task'))
    const l3Ended = settled(ctx, l3.childId)

    // The middle layer finishes while its child is still running.
    gateParent.resolve(undefined)
    await expect(l2.result).resolves.toMatchObject({ provisional: true })
    expect(notices).toHaveLength(1)
    expect(notices[0]).toContain('parent conclusion')
    // Its conclusion is provisional because a descendant is still live.
    expect(notices[0]).toContain('This conclusion is provisional')
    expect(ctx.agents.get(l2.childId)).toBeUndefined()
    expect(ctx.subagents.progressOf(l1)).toMatchObject({ outstanding: 1 })

    // Decision (model A): the middle layer is never woken for a late result —
    // settling it already disposed its handle and removed it from residency, so
    // no request exists to wake. The result goes to the nearest live ancestor
    // ρ(a) instead, and the grandparent is the only recipient above it.
    gateChild.resolve(undefined)
    await l3Ended
    expect(notices).toHaveLength(2)
    expect(notices[1]).toContain('child later conclusion')
    expect(notices[1]).toContain('provisional conclusion')
    expect(notices[1]).toContain(l2.childId)
    expect(ctx.subagents.progressOf(l1)).toMatchObject({ outstanding: 0 })
  })

  it('adds no upward message when every child settled before its parent ended', async () => {
    const gateParent = Promise.withResolvers<undefined>()
    const { ctx, l1 } = await setup(new GatedAdapter([
      { chunks: textResponse('parent conclusion'), gate: gateParent.promise },
      { chunks: textResponse('child conclusion') },
    ]))
    const notices = watchMessages(l1)
    const l2 = await ctx.subagents.startActivation(spec(l1, 'l2 task'))
    const l2Agent = ctx.agents.get(l2.childId)!
    const l3 = await ctx.subagents.startActivation(spec(l2Agent, 'l3 task'))
    const l2Ended = settled(ctx, l2.childId)

    // The child settles first, while its parent's turn is still open: its notice
    // steers into that running turn, so the parent is left with no pending input
    // and never reaches a settle that still has a live descendant.
    await settled(ctx, l3.childId)
    gateParent.resolve(undefined)
    await l2Ended
    // The parked root processes the single notice before it is idle again.
    await l1.whenIdle()

    // Exactly one upward message (the parent's own settlement), no provisional
    // conclusion, and a fully quiescent subtree: zero extra increments.
    expect(notices).toHaveLength(1)
    expect(notices[0]).toContain('parent conclusion')
    expect(notices.join('\n')).not.toContain('provisional')
    expect(ctx.subagents.progressOf(l1)).toEqual({ outstanding: 0, quiescent: true })
  })

  it('relays each late result once across two settled layers', async () => {
    const gateL2 = Promise.withResolvers<undefined>()
    const gateL3 = Promise.withResolvers<undefined>()
    const gateL4 = Promise.withResolvers<undefined>()
    const { ctx, l1 } = await setup(new GatedAdapter([
      { chunks: textResponse('l2 conclusion'), gate: gateL2.promise },
      { chunks: textResponse('l3 conclusion'), gate: gateL3.promise },
      { chunks: textResponse('l4 conclusion'), gate: gateL4.promise },
    ]))
    const notices = watchMessages(l1)
    const l2 = await ctx.subagents.startActivation(spec(l1, 'l2 task'))
    const l2Agent = ctx.agents.get(l2.childId)!
    const l3 = await ctx.subagents.startActivation(spec(l2Agent, 'l3 task'))
    const l3Agent = ctx.agents.get(l3.childId)!
    const l4 = await ctx.subagents.startActivation(spec(l3Agent, 'l4 task'))
    const l3Ended = settled(ctx, l3.childId)
    const l4Ended = settled(ctx, l4.childId)

    // Each layer settles in turn, so every notice resolves against a subtree
    // whose lower layers are already gone rather than racing them.
    gateL2.resolve(undefined)
    await l2.result
    gateL3.resolve(undefined)
    await l3Ended
    gateL4.resolve(undefined)
    await l4Ended

    // Two late results (L3's and L4's), each reported exactly once.
    expect(notices).toHaveLength(3)
    expect(notices[1]).toContain('l3 conclusion')
    expect(notices[2]).toContain('l4 conclusion')
    expect(notices.filter(notice => notice.includes('provisional conclusion'))).toHaveLength(2)
    expect(ctx.subagents.progressOf(l1)).toMatchObject({ outstanding: 0 })
  })

  it('relays to the grandparent when the direct parent is closing', async () => {
    const gateChild = Promise.withResolvers<undefined>()
    const { ctx, l1 } = await setup(new GatedAdapter([
      { chunks: textResponse('parent conclusion') },
      { chunks: textResponse('child later conclusion'), gate: gateChild.promise },
    ]))
    const notices = watchMessages(l1)
    const l2 = await ctx.subagents.startActivation(spec(l1, 'l2 task'))
    const l2Agent = ctx.agents.get(l2.childId)!
    const l3 = await ctx.subagents.startActivation(spec(l2Agent, 'l3 task'))
    const l3Ended = settled(ctx, l3.childId)
    await l2Agent.whenIdle()

    // Hold the middle layer's handle disposal open: while it runs, that layer is
    // still ACTIVE and still resident but accepts no input, which is the window
    // where crediting it would swallow this result.
    const activation = managerState(ctx).resident.get(l2.childId)!
    const handle = requireLocalActivation(activation).handle
    const held = Promise.withResolvers<undefined>()
    const realDispose = handle.dispose.bind(handle)
    vi.spyOn(handle, 'dispose').mockImplementation(async () => {
      await held.promise
      await realDispose()
    })
    const closing = l2.dispose()
    expect(managerState(ctx).resident.get(l2.childId)?.closing).toBeDefined()

    gateChild.resolve(undefined)
    await l3Ended
    expect(notices).toHaveLength(1)
    expect(notices[0]).toContain('child later conclusion')
    expect(notices[0]).toContain('provisional conclusion')
    held.resolve(undefined)
    await closing
    expect(ctx.agents.get(l3.childId)).toBeUndefined()
  })

  it('records an orphaned settlement when no ancestor is live', async () => {
    const { ctx, l1 } = await setup(new GatedAdapter([]))
    const orphaned: SubagentOrphanedSettlement[] = []
    ctx.on('subagent/late-settlement-orphaned', (info) => { orphaned.push(info) })
    const warnings: string[] = []
    ctx.logger.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')) }
    // A tree whose root and middle layer are both gone: the activation's own
    // residency epoch still settles, but no ancestor can receive its result.
    const goneRoot = brandString<SessionId>('gone-root')
    const goneParent = brandString<SessionId>('gone-parent')
    const child = (await ctx.agents.create({ sessionId: brandString<SessionId>('orphaned-child') })).agent
    bindSubagentActivation(ctx, child, l1, [goneRoot, goneParent])
    const activation = { ...managerState(ctx).resident.get(child.id)!, delivery: 'parent' as const, accepted: true }
    expect(() => {
      subagentManager(ctx)['notifySettlement'](activation, {
        output: [{ type: 'text', text: 'orphan conclusion\nsecond line' }],
        stopReason: 'completed',
        provisional: true,
      })
    }).not.toThrow()
    expect(orphaned).toEqual([{
      childId: child.id,
      ancestors: [goneRoot, goneParent],
      summary: 'orphan conclusion',
      stopReason: 'completed',
    }])
    // The visible landing point: one stable log line carrying the same fields,
    // readable after the fact when no lifecycle listener is attached.
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('subagent late settlement orphaned:')
    expect(warnings[0]).toContain(`child=${child.id}`)
    expect(warnings[0]).toContain('stopReason=completed')
    expect(warnings[0]).toContain(`ancestors=${goneRoot}>${goneParent}`)
    expect(warnings[0]).toContain('summary="orphan conclusion"')
  })

  it('still relays a resumed child result after its creator settled, without reviving the creator', async () => {
    // Lead-specified construction: settle the creator FIRST, then interrupt the
    // child, then continue it through the send_message path. Nothing here waits
    // on a timer: the creator's own result and the child's lifecycle end edge
    // are the settle signals.
    const gateParent = Promise.withResolvers<undefined>()
    const gateInterrupted = Promise.withResolvers<undefined>()
    const gateContinued = Promise.withResolvers<undefined>()
    const { ctx, l1 } = await setup(new GatedAdapter([
      { chunks: textResponse('parent conclusion'), gate: gateParent.promise },
      { chunks: textResponse('interrupted run'), gate: gateInterrupted.promise },
      { chunks: textResponse('continued conclusion'), gate: gateContinued.promise },
    ]))
    const notices = watchMessages(l1)
    const l2 = await ctx.subagents.startActivation(spec(l1, 'l2 task'))
    const l2Agent = ctx.agents.get(l2.childId)!
    const l3 = await ctx.subagents.startActivation(spec(l2Agent, 'l3 task'))

    // 1. The creator settles while its child is still running: provisional.
    gateParent.resolve(undefined)
    await expect(l2.result).resolves.toMatchObject({ provisional: true })
    expect(notices).toHaveLength(1)
    expect(notices[0]).toContain('This conclusion is provisional')
    expect(ctx.agents.get(l2.childId)).toBeUndefined()

    // 2. The user interrupts the still-running child. `interrupt` cancels with
    // `keepInbox: true` (manager.ts:263), so the activation stays resident and
    // its settlement state stays 'wait' (manager.ts:1169) instead of settling.
    ctx.subagents.interrupt(l3.childId, { kind: 'ancestor', agent: l1 })
    gateInterrupted.resolve(undefined)
    expect(managerState(ctx).resident.get(l3.childId)?.closing).toBeUndefined()

    // 3. The child is continued through the manager's delivery path.
    const l3Ended = settled(ctx, l3.childId)
    await continueChild(ctx, l3.childId, 'continue please')

    // 4. Its final result arrives after the creator is gone: the increment goes
    // to the nearest live ancestor, and the dead creator is not revived.
    gateContinued.resolve(undefined)
    await l3Ended
    expect(notices).toHaveLength(2)
    expect(notices[1]).toContain('continued conclusion')
    expect(notices[1]).toContain('provisional conclusion')
    expect(notices[1]).toContain(l2.childId)
    expect(ctx.agents.get(l2.childId)).toBeUndefined()
    expect(managerState(ctx).resident.has(l2.childId)).toBe(false)
  })
})
