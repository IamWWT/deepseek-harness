import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import { mountWorkingDirectoryFixture } from '../../subagent/tests/working-directory-fixture.ts'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { createTestAgent, mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SubagentRuntime, { NO_START_CAPABILITIES, type SubagentResult } from '@deepseek-ai/dsh-subagent'
import type { SubagentCatalogEntry } from '@deepseek-ai/dsh-subagent'
import * as SubagentSpawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import * as tool from '../src/index.ts'
import { parkParent } from './park-parent.ts'
import { TestSessionQuery } from './test-session-query.ts'
import { brandString } from '@deepseek-ai/dsh-brand'

/** One scripted response that may wait on a caller-released gate before streaming. */
interface GatedEntry {
  chunks: StreamChunk[]
  gate?: Promise<undefined>
}

/** Adapter whose entries can hold a model call open until the test releases it. */
class GatedAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []

  constructor(private script: GatedEntry[]) {
    super()
  }

  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    const entry = this.script.shift()
    if (!entry) throw new Error('GatedAdapter: script exhausted')
    if (entry.gate) await entry.gate
    for (const chunk of entry.chunks) {
      if (options.signal?.aborted) throw new Error('aborted')
      yield chunk
    }
  }
}

const testToolSignal = new AbortController().signal

const roots: string[] = []
const contexts = new Set<Context>()
afterEach(async () => {
  vi.restoreAllMocks()
  for (const ctx of contexts) await ctx.fiber.dispose()
  contexts.clear()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

async function setupWith(adapter: MockAdapter | GatedAdapter, options: { maxTotalDescendants?: number } = {}) {
  const ctx = new Context()
  contexts.add(ctx)
  await mountAgentLoopTestDependencies(ctx)
  const root = mkdtempSync(join(tmpdir(), 'dsh-tool-list-agents-'))
  roots.push(root)
  await ctx.plugin(JsonlSessionPersistence, { root })
  await ctx.plugin(TestSessionQuery)
  await ctx.plugin(AgentLoop, {})
  await mountWorkingDirectoryFixture(ctx)
  await ctx.plugin(SubagentRuntime,
    options.maxTotalDescendants === undefined ? {} : { maxTotalDescendants: options.maxTotalDescendants })
  await ctx.plugin(SubagentSpawn, { providerName: 'spawn' })
  await ctx.plugin(tool)
  ctx.llm.registerAdapter(['mock'], adapter)
  const parent = await createTestAgent(ctx, brandString<SessionId>('parent'), { provider: 'mock', model: 'mock' })
  parkParent(ctx, parent)
  return { ctx, parent, adapter }
}

async function setup(script: ConstructorParameters<typeof MockAdapter>[0]) {
  return setupWith(new MockAdapter(script))
}

function text(result: { content: readonly { type: string; text?: string }[] }): string {
  return result.content.filter(block => block.type === 'text').map(block => block.text).join('')
}

let calls = 0
function callTool(
  ctx: Context,
  name: string,
  args: unknown,
  agent?: unknown,
  signal: AbortSignal = testToolSignal,
) {
  return executeToolFixture(ctx, {
    signal,
    callId: brandString<ToolCallId>(`call-${++calls}`),
    name,
    arguments: args,
    ...agent !== undefined ? { agent: agent as never } : {},
  })
}

/** Wait until a continuable child released its current Activation. */
async function waitNoActivation(ctx: Context, childId: SessionId): Promise<void> {
  await vi.waitFor(() => {
    expect(ctx.agents.get(childId)).toBeUndefined()
  }, { timeout: 5_000 })
}

describe('list_agents', () => {
  it('lists a settled caller-delivery local child by name', async () => {
    const { ctx, parent } = await setup([textResponse('private result')])
    const started = await ctx.subagents.startActivation({
      delivery: 'caller', provider: 'spawn', label: 'workflow child',
      prompt: [{ type: 'text', text: 'child task' }], parent,
      signal: testToolSignal,
    })
    await started.result
    await started.dispose()

    const result = await callTool(ctx, 'list_agents', {}, parent)
    expect(result.isError).toBe(false)
    expect(text(result)).toBe('Subagent capacity: running=0, limit=8\nlead [inactive] — root agent\nagent-1 [inactive] — workflow child')
    expect(result.isError ? undefined : result.value).toEqual({ running: 0, limit: 8, created: 1, agents: [
      { name: 'lead', status: 'inactive', description: 'root agent' },
      { name: 'agent-1', status: 'inactive', description: 'workflow child' },
    ] })
  })

  it('omits external leaves without diagnostics', async () => {
    const { ctx, parent } = await setup([])
    parent.session.append('subagent/catalog', {
      version: 2, childId: brandString<SessionId>('external-child'), childCreatedAt: 1,
      mode: 'external', label: 'external child',
    })
    const result = await callTool(ctx, 'list_agents', {}, parent)
    expect(result.isError).toBe(false)
    expect(text(result)).toBe('Subagent capacity: running=0, limit=8\nlead [inactive] — root agent')
  })

  it('counts a live external child even though it has no member row', async () => {
    const { ctx, parent } = await setup([])
    const result = Promise.withResolvers<SubagentResult>()
    ctx.subagents.registerProvider({
      name: 'external', inheritsParentContext: false, capabilities: NO_START_CAPABILITIES,
      start: async () => ({
        id: brandString<SessionId>('live-external'), result: result.promise,
        dispose: async () => { result.resolve({ output: [], stopReason: 'completed' }) },
      }),
    })
    const started = await ctx.subagents.startActivation({
      delivery: 'caller', provider: 'external', label: 'external work',
      prompt: [], parent, signal: testToolSignal,
    })
    try {
      const listed = await callTool(ctx, 'list_agents', {}, parent)
      expect(listed.isError ? undefined : listed.value).toEqual({
        running: 1, limit: 8, created: 1,
        agents: [{ name: 'lead', status: 'inactive', description: 'root agent' }],
      })
    } finally {
      result.resolve({ output: [], stopReason: 'completed' })
      await started.result
      await started.dispose()
    }
    const settled = await callTool(ctx, 'list_agents', {}, parent)
    expect(settled.isError ? undefined : settled.value).toMatchObject({ running: 0, limit: 8 })
  })

  it('registers list_agents once, globally, without parameters', async () => {
    const { ctx } = await setup([])
    const schemas = ctx.tools.getAll().filter(schema => schema.name === 'list_agents')
    expect(schemas).toHaveLength(1)
    const parameters = schemas[0]!.parameters as {
      properties?: Record<string, { enum?: string[]; description?: string }>
      required?: string[]
    }
    expect(Object.keys(parameters.properties ?? {})).toEqual([])
    expect(parameters.required ?? []).toEqual([])
    expect(schemas[0]?.description).toContain('You can message any other agent in the subagent tree')
    expect(ctx.tools.get('list_agents')?.isConcurrencySafe?.({})).toBe(true)
    expect(ctx.tools.get('list_agents')?.host).toBe('independent')
  })

  it('renders the Lead when the tree has no children', async () => {
    const { ctx, parent } = await setup([])
    await ctx.sessions.flush(parent.session)
    const result = await callTool(ctx, 'list_agents', {}, parent)
    expect(result.isError).toBe(false)
    expect(text(result)).toBe('Subagent capacity: running=0, limit=8\nlead [inactive] — root agent')
  })

  it('renders direct children in array order with registry statuses', async () => {
    const { ctx, parent } = await setup([textResponse('done')])
    const started = await ctx.subagents.startActivation({ delivery: 'parent',
      provider: 'spawn',
      label: 'real child',
      prompt: [{ type: 'text', text: 'child task' }], parent,
      signal: testToolSignal,
    })
    await waitNoActivation(ctx, started.childId)
    // Pin the render deterministically past the service: the tool is a thin
    // adapter, so its fixed text forms are what this test pins. Status comes
    // from the live Agent registry, stubbed per candidate id.
    const entries = [
      {
        id: brandString<SessionId>('one-shot-child'),
        createdAt: 1,
        label: 'finished once',
        mode: 'one-shot',
      },
      {
        id: started.childId,
        createdAt: 2,
        label: 'real child',
        mode: 'continuable',
      },
      {
        id: brandString<SessionId>('running-child'),
        createdAt: 3,
        label: 'still working',
        mode: 'continuable',
        name: 'runner',
      },
      {
        id: brandString<SessionId>('waiting-child'),
        createdAt: 4,
        label: 'waiting on descendants',
        mode: 'continuable',
      },
    ] satisfies SubagentCatalogEntry[]
    ctx.subagents.listDescendants = () => Promise.resolve(entries.map(entry => ({
      ...entry, kind: 'child' as const, activity: 'inactive' as const, hasChildren: false,
      parentId: parent.id, depth: 1, ...'name' in entry ? { path: entry.name } : {},
    })))
    const agents = new Map<string, {
      status: 'running' | 'idle'
    }>([
      ['running-child', { status: 'running' }],
      ['waiting-child', { status: 'idle' }],
    ])
    vi.spyOn(ctx.agents, 'get').mockImplementation(id => id === parent.id ? parent : agents.get(id) as never)
    const budgetOf = ctx.subagents.budgetOf.bind(ctx.subagents)
    vi.spyOn(ctx.subagents, 'budgetOf').mockImplementation(agent =>
      agent === parent ? budgetOf(agent) : { created: 0 })
    const result = await callTool(ctx, 'list_agents', {}, parent)
    expect(result.isError).toBe(false)
    expect(text(result)).toBe(
      'Subagent capacity: running=0, limit=8\nlead [inactive] — root agent\n'
      + `${started.childId} [inactive] — real child\n`
      + 'runner [running] starting — still working\n'
      + 'waiting-child [inactive] — waiting on descendants',
    )
  })

  it('always lists descendants and forwards the caller id and cancellation signal', async () => {
    const { ctx, parent } = await setup([])
    const signal = new AbortController().signal
    const listDescendants = vi.spyOn(ctx.subagents, 'listDescendants').mockResolvedValue([])

    const result = await callTool(ctx, 'list_agents', {}, parent, signal)

    expect(result.isError).toBe(false)
    expect(listDescendants).toHaveBeenCalledWith(parent.id, signal)
  })

  it('reports an unreadable historical branch alongside a settled continuable child', async () => {
    const { ctx, parent } = await setup([textResponse('done')])
    parent.session.append('subagent/catalog', {
      version: 1, childId: brandString<SessionId>('historical-one-shot'), childCreatedAt: 1,
      mode: 'one-shot', label: 'finished once',
    })
    const started = await ctx.subagents.startActivation({ delivery: 'parent',
      provider: 'spawn',
      label: 'summarize the doc',
      prompt: [{ type: 'text', text: 'child task' }], parent,
      signal: testToolSignal,
    })
    await waitNoActivation(ctx, started.childId)
    const result = await callTool(ctx, 'list_agents', {}, parent)
    expect(result.isError).toBe(false)
    expect(text(result)).toBe(
      'Subagent capacity: running=0, limit=8\nlead [inactive] — root agent\n'
      + 'historical-one-shot [unavailable]\n'
      + 'agent-1 [inactive] — summarize the doc',
    )
  })

  it('describes inactive as turn availability and pins the status vocabulary', async () => {
    const { ctx } = await setup([])
    const schema = ctx.tools.getAll().find(candidate => candidate.name === 'list_agents')
    // Completion reaches the parent through its notice; listing is discovery,
    // so its inactive status must not send the model looking for a result.
    expect(schema?.description).toContain('While you remain active, you will be notified when a direct child finishes')
    expect(schema?.description).toContain('inactive means no turn is executing')
    expect(schema?.description).toContain('Persisted catalog entries count after restart')
    expect(schema?.description).toContain('reuse a compatible existing agent with send_message')
    // The enum is the closed vocabulary the model renders, so pin it rather than
    // scanning prose that legitimately reads "not to poll for completion".
    expect(ctx.tools.get('list_agents')?.output.schema.properties?.agents?.items?.properties?.status?.enum)
      .toEqual(['running', 'inactive', 'corrupt', 'unsupported', 'unavailable'])
  })

  it('fails loud when invoked without a calling agent', async () => {
    const { ctx } = await setup([])
    const result = await callTool(ctx, 'list_agents', {})
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('requires a calling agent')
    expect(result.error?.info).toEqual({ name: 'ToolContextUnavailableError', code: 'TOOL_CONTEXT_UNAVAILABLE' })
  })

  it('unregisters with its plugin fiber (HMR safety)', async () => {
    const ctx = new Context()
    contexts.add(ctx)
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(AgentLoop, {})
    await mountWorkingDirectoryFixture(ctx)
    await ctx.plugin(SubagentRuntime)
    const fiber = await ctx.plugin(tool)
    expect(ctx.tools.getAll().some(schema => schema.name === 'list_agents')).toBe(true)
    await fiber.dispose()
    expect(ctx.tools.getAll().some(schema => schema.name === 'list_agents')).toBe(false)
  })

  it('has the namespace-plugin export shape', () => {
    expect('default' in tool).toBe(false)
    expect(tool.name).toBe('tool-subagent-control')
    expect(tool.inject).toEqual(['tools', 'subagents', 'agents', 'systemPrompt'])
    expect(typeof tool.apply).toBe('function')
  })

  it('walks the complete descendant tree in pre-order with full names', async () => {
    const releaseChild = Promise.withResolvers<undefined>()
    const releaseGrandchild = Promise.withResolvers<undefined>()
    const adapter = new GatedAdapter([
      { chunks: textResponse('child'), gate: releaseChild.promise },
      { chunks: textResponse('grandchild'), gate: releaseGrandchild.promise },
    ])
    const { ctx, parent } = await setupWith(adapter)
    const started = await ctx.subagents.startActivation({ delivery: 'parent',
      provider: 'spawn',
      label: 'waiting branch',
      prompt: [{ type: 'text', text: 'branch work' }], parent,
      signal: testToolSignal,
    })
    await vi.waitFor(() => { expect(adapter.requests).toHaveLength(1) })
    const child = ctx.agents.get(started.childId)!
    const grandchild = await ctx.subagents.startActivation({ delivery: 'parent',
      provider: 'spawn',
      label: 'nested leaf',
      prompt: [{ type: 'text', text: 'leaf work' }], parent: child,
      signal: testToolSignal,
    })
    await vi.waitFor(() => { expect(adapter.requests).toHaveLength(2) })
    // The creation tree remains discoverable after the intermediate instance finishes.
    releaseChild.resolve(undefined)
    await vi.waitFor(() => {
      expect(ctx.agents.get(started.childId)).toBeUndefined()
    }, { timeout: 5_000 })

    const result = await callTool(ctx, 'list_agents', {}, parent)
    expect(result.isError).toBe(false)
    expect(text(result)).toBe(
      'Subagent capacity: running=1, limit=8\nlead [inactive] — root agent\n'
      + 'agent-1 [inactive] — waiting branch\n'
      + 'agent-1/agent-1 [running] turn 1 (step running) — nested leaf',
    )

    expect(text(await callTool(ctx, 'list_agents', {}, ctx.agents.get(grandchild.childId)))).toBe(text(result))

    releaseGrandchild.resolve(undefined)
    await waitNoActivation(ctx, grandchild.childId)
    await waitNoActivation(ctx, started.childId)
  })

  it('omits one-shot intermediates from descendants output while surfacing what they own', async () => {
    const { ctx, parent } = await setup([])
    // Deterministic service rows: a one-shot intermediate owning a continuable
    // leaf, plus a positioned diagnostic. The tool filters only the one-shot.
    ctx.subagents.listDescendants = () => Promise.resolve([
      {
        kind: 'child',
        id: brandString<SessionId>('one-shot-mid'),
        label: 'one-shot intermediate',
        mode: 'one-shot',
        activity: 'inactive',
        hasChildren: true,
        parentId: parent.id,
        depth: 1,
      },
      {
        kind: 'child',
        id: brandString<SessionId>('deep-leaf'),
        label: 'deep leaf',
        mode: 'continuable',
        activity: 'inactive',
        hasChildren: false,
        parentId: brandString<SessionId>('one-shot-mid'),
        depth: 2,
      },
      {
        kind: 'diagnostic',
        id: brandString<SessionId>('broken-node'),
        reason: 'unavailable',
        parentId: parent.id,
        depth: 1,
      },
    ])
    const result = await callTool(ctx, 'list_agents', {}, parent)
    expect(result.isError).toBe(false)
    expect(text(result)).toBe(
      'Subagent capacity: running=0, limit=8\nlead [inactive] — root agent\n'
      + 'deep-leaf [inactive] — deep leaf\n'
      + 'broken-node [unavailable]',
    )
  })

  it('shows the same complete subagent tree from the root and each branch', async () => {
    const release = Promise.withResolvers<undefined>()
    const releaseDelta = Promise.withResolvers<undefined>()
    const adapter = new GatedAdapter([
      { chunks: textResponse('alpha'), gate: release.promise },
      { chunks: textResponse('beta') },
      { chunks: textResponse('gamma') },
      { chunks: textResponse('delta'), gate: releaseDelta.promise },
    ])
    const { ctx, parent } = await setupWith(adapter)
    const start = async (label: string) => (await ctx.subagents.startActivation({
      delivery: 'caller', provider: 'spawn', label,
      prompt: [{ type: 'text', text: label }], parent, signal: testToolSignal,
    })).childId
    const alpha = await start('alpha task')
    await vi.waitFor(() => { expect(adapter.requests).toHaveLength(1) })
    const beta = await start('beta task')
    await waitNoActivation(ctx, beta)
    const gamma = await start('gamma task')
    await waitNoActivation(ctx, gamma)
    const delta = await start('delta task')
    await vi.waitFor(() => { expect(adapter.requests).toHaveLength(4) })

    const expected = [
      'Subagent capacity: running=2, limit=8\nlead [inactive] — root agent',
      'agent-1 [running] turn 1 (step running) — alpha task',
      'agent-2 [inactive] — beta task',
      'agent-3 [inactive] — gamma task',
      'agent-4 [running] turn 1 (step running) — delta task',
    ].join('\n')
    for (const caller of [parent, ctx.agents.get(alpha), ctx.agents.get(delta)]) {
      const result = await callTool(ctx, 'list_agents', {}, caller)
      expect(result.isError).toBe(false)
      expect(text(result)).toBe(expected)
    }

    release.resolve(undefined)
    releaseDelta.resolve(undefined)
    await waitNoActivation(ctx, alpha)
    await waitNoActivation(ctx, delta)
  })

  it('reports live progress for a loaded member and leaves a cold idle member unprobed', async () => {
    const release = Promise.withResolvers<undefined>()
    const adapter = new GatedAdapter([{ chunks: textResponse('alpha'), gate: release.promise }])
    const { ctx, parent } = await setupWith(adapter)
    const running = (await ctx.subagents.startActivation({
      delivery: 'caller', provider: 'spawn', label: 'live work',
      prompt: [{ type: 'text', text: 'live work' }], parent, signal: testToolSignal,
    })).childId
    await vi.waitFor(() => { expect(adapter.requests).toHaveLength(1) })
    // A settled child whose Agent is gone: reading it would restore the log.
    const cold = (await ctx.subagents.startActivation({
      delivery: 'caller', provider: 'spawn', label: 'cold work',
      prompt: [{ type: 'text', text: 'cold work' }], parent, signal: testToolSignal,
    })).childId
    await waitNoActivation(ctx, cold)

    const result = await callTool(ctx, 'list_agents', {}, parent)
    expect(result.isError).toBe(false)
    const rows = (result.value as { agents: { name: string }[] }).agents
    const live = rows.find(row => row.name === 'agent-1')
    expect(live).toMatchObject({ status: 'running', turn: 1, stepOpen: true })
    // The idle child is still a member the model can message, but its progress
    // is unknown rather than zero: no turn, no tokens, no Session read.
    // The cold row keeps its durable shape with no progress keys at all, which
    // is what "not loaded, so unknown" must look like to the model.
    expect(rows.find(row => row.name === 'agent-2')).toEqual({ name: 'agent-2', status: 'inactive', description: 'cold work' })

    release.resolve(undefined)
    await waitNoActivation(ctx, running)
  })

  it('reports the cumulative budget only when a cap is configured', async () => {
    const release = Promise.withResolvers<undefined>()
    const adapter = new GatedAdapter([{ chunks: textResponse('alpha'), gate: release.promise }])
    const { ctx, parent } = await setupWith(adapter, { maxTotalDescendants: 3 })
    const live = (await ctx.subagents.startActivation({
      delivery: 'caller', provider: 'spawn', label: 'live work',
      prompt: [{ type: 'text', text: 'live work' }], parent, signal: testToolSignal,
    })).childId
    await vi.waitFor(() => { expect(adapter.requests).toHaveLength(1) })

    const capped = await callTool(ctx, 'list_agents', {}, parent)
    expect(capped.isError).toBe(false)
    const value = capped.value as { running: number; created: number; totalLimit?: number }
    expect(value).toMatchObject({ running: 1, created: 1, totalLimit: 3 })
    expect(text(capped)).toContain('Subagent budget: created=1/3')
    // A loaded member carries its own spent budget, which is how a coordinator
    // sees how much room a collaborator has left before delegating to it.
    expect(text(capped)).toContain('agent-1 [running] turn 1 (step running) · created 0/3')

    release.resolve(undefined)
    await waitNoActivation(ctx, live)
    // Settling freed the live slot but not the budget: this asymmetry is the
    // entire reason the cumulative cap exists, so the read must keep showing 1.
    const afterSettle = await callTool(ctx, 'list_agents', {}, parent)
    expect(afterSettle.value).toMatchObject({ running: 0, created: 1 })

    // Without a cap the line stays out, so a cap-less deployment pays no noise.
    const plain = await setupWith(new MockAdapter([]))
    const uncapped = await callTool(plain.ctx, 'list_agents', {}, plain.parent)
    expect(uncapped.value).toMatchObject({ created: 0 })
    expect(uncapped.value).not.toHaveProperty('totalLimit')
    expect(text(uncapped)).not.toContain('Subagent budget:')
  })
})

describe('list_agents context pressure', () => {
  it('distinguishes the current projection from cumulative usage and missing values', async () => {
    const { pressureOf } = await import('../src/list-agents.ts')
    expect(pressureOf({ pressureTokens: 5100, projectedTokens: 3500, contextWindow: 10000 }))
      .toEqual({ usedTokens: 3500, contextWindow: 10000, contextPercent: 35 })
    expect(pressureOf({ pressureTokens: 3501, contextWindow: 10000 }).contextPercent).toBeGreaterThan(35)
    expect(pressureOf({ contextWindow: 10000 })).toEqual({})
    expect(pressureOf({ pressureTokens: 12, contextWindow: 0 })).toEqual({})
  })
})
