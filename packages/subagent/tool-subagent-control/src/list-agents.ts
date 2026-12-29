/**
 * Discover the caller's entire subagent tree and, for every loaded member,
 * its live progress; the control plugin owns registration.
 *
 * The tree shape comes from durable parent catalogs. Progress comes from the
 * member's own Session projections — the same folds the web client renders in
 * the subagents panel — so the model and the user read one truth instead of
 * two. Only loaded members are probed: a cold Session observation restores the
 * whole log, which costs memory and would make a status call a wake-up.
 * @module @deepseek-ai/dsh-tool-subagent-control/list-agents
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-token-meter'
import { defineTool, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
// Declares `ctx.agents`.
import type {} from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { ROOT_AGENT_NAME } from '@deepseek-ai/dsh-subagent'
import type { SubagentDescendantListEntry } from '@deepseek-ai/dsh-subagent'
import { foldTail } from './log-tail.ts'

type ListAgentsStatus = 'running' | 'inactive' | 'corrupt' | 'unsupported' | 'unavailable'

/** Live progress of one loaded tree member; every field is independently absent. */
interface ListAgentsActivity {
  readonly usedTokens?: number
  readonly contextWindow?: number
  readonly contextPercent?: number
  /** Accumulated turn time in milliseconds; the open turn counts up to this read. */
  readonly elapsedMs?: number
  /** Latest turn number recorded by the member; absent before its first turn. */
  readonly turn?: number
  /** Whether a step is still open, meaning the member is inside a model call or tool execution. */
  readonly stepOpen?: boolean
  /** Summed provider usage of every bucket; absent when the member reported none. */
  readonly tokens?: number
  /** Messages waiting for the member's next step; absent when none are pending. */
  readonly pending?: number
  /** Whether the member's latest closed turn finished normally; absent while one is open. */
  readonly completed?: boolean
  /** Most recent tool call, so a status read says what the member is doing, not only that it is busy. */
  readonly tool?: string
  /** Whether that call has no result yet: the member sits inside this tool right now. */
  readonly toolRunning?: boolean
  /** The member's own latest assistant text, collapsed and shortened, as its progress statement. */
  readonly note?: string
}

/** One model-facing tree member; unreadable branches report their failure as status. */
interface ListAgentsEntry extends Partial<ListAgentsActivity> {
  readonly name: string
  readonly status: ListAgentsStatus
  readonly description?: string
  /** Direct seats occupied by this member; absent when it is not resident. */
  readonly created?: number
}

/** Report turn activity without exposing whether the child is loaded. */
function statusOf(agents: Pick<Context['agents'], 'get'>, id: SessionId): 'running' | 'inactive' {
  return agents.get(id)?.status === 'running' ? 'running' : 'inactive'
}

/**
 * Derive the context-pressure activity from a set of token counts.
 * @param pressure - projected or pressure tokens and the context window; omitted fields report no activity.
 * @returns the activity fields, or an empty activity when the window or token usage is unavailable.
 */
export function pressureOf(pressure?: { projectedTokens?: number; pressureTokens?: number; contextWindow?: number }): ListAgentsActivity {
  const usedTokens = pressure?.projectedTokens ?? pressure?.pressureTokens
  const contextWindow = pressure?.contextWindow
  if (usedTokens === undefined || contextWindow === undefined || contextWindow <= 0) return {}
  return { usedTokens, contextWindow, contextPercent: Math.ceil(usedTokens * 1000 / contextWindow) / 10 }
}

/**
 * Fold one loaded member's progress from live process state and its own
 * Session projections.
 * @param ctx - context carrying the Session query service and the Agent loop.
 * @param id - the member's Session identity.
 * @param running - whether the member currently executes a turn.
 * @param now - reference time for the open turn's duration.
 * @param signal - cancellation forwarded to the Session observation.
 * @returns the activity, or `undefined` when the member is not loaded or unreadable.
 */
async function probeActivity(
  ctx: Context,
  id: SessionId,
  running: boolean,
  now: number,
  signal: AbortSignal,
): Promise<ListAgentsActivity | undefined> {
  const query = ctx.get('sessionQuery')
  const agent = ctx.agents.get(id)
  try {
    // Cold children use only their persisted projection cache. Never restore a log to measure it.
    if (agent === undefined) {
      const stored = await ctx.get('sessionPersistence')?.stat(id, { signal })
      if (!stored || stored.header.id !== id) return undefined
      const cached = ctx.sessionProjections.getProjectionsFromCache(stored.header, ['contextPressure'])
      return pressureOf(cached?.values.contextPressure)
    }
    if (query === undefined) return undefined
    // Turn and step positions belong to the Agent registry's own projection
    // handle, which is not part of the summary projection map.
    const boundary = ctx.agents.turnBoundaryOf(agent.session)
    using observation = await query.observeSession(id, { signal })
    const values = observation.projections?.values
    const timing = values?.subagentTiming
    const usage = values?.tokenUsage
    const pending = values?.inbox?.['next-step'].length
    const tokens = usage === undefined
      ? undefined
      : usage.uncachedInputTokens + usage.outputTokens
        + usage.cacheReadTokens + usage.cacheWriteTokens
    const elapsedMs = timing === undefined
      ? undefined
      : timing.settledMs + (timing.active === undefined
        ? 0
        : Math.max(0, (running ? now : timing.active.through) - timing.active.since))
    // Every field is independently absent: a member may have timing but no
    // usage, or usage but no descriptor-backed timing fold. A zero duration or
    // turn number carries no information, so it stays out of the payload
    // instead of padding every idle row.
    return {
      ...pressureOf(values?.contextPressure),
      ...elapsedMs === undefined || elapsedMs <= 0 ? {} : { elapsedMs },
      ...boundary.lastTurn <= 0
        ? {}
        : { turn: boundary.lastTurn, stepOpen: boundary.lastStepBoundary?.kind === 'start' },
      ...tokens === undefined ? {} : { tokens },
      ...pending === undefined || pending === 0 ? {} : { pending },
      ...timing?.lastTurnCompleted === undefined ? {} : { completed: timing.lastTurnCompleted },
      // The log tail answers "doing what", which turn counters alone cannot.
      // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
      ...foldTail(observation.events),
    }
  } catch (error) {
    if (signal.aborted) throw error
    // An unreadable member is still a tree member; its status row carries the
    // catalog diagnostic and the activity is simply unknown.
    return undefined
  }
}

/** One projected row paired with the Session identity its activity probe needs. */
interface ProjectedRow {
  readonly id: SessionId
  readonly row: ListAgentsEntry
}

/** Project one service row into the model-facing entry, or omit a one-shot or external child. */
function project(
  agents: Pick<Context['agents'], 'get'>,
  entry: SubagentDescendantListEntry,
): ProjectedRow | undefined {
  const name = entry.path ?? entry.id
  if (entry.kind === 'diagnostic') return { id: entry.id, row: { name, status: entry.reason } }
  // One-shot children cannot be continued by send_message, so the model
  // never selects them; discovery still traversed them for descendants.
  if (entry.mode !== 'continuable') return undefined
  return { id: entry.id, row: { name, status: statusOf(agents, entry.id), description: entry.label } }
}

/** Compact whole-second duration: `48s`, `12m34s`, `2h05m`, `3d04h`. */
function formatElapsed(ms: number): string {
  const totalSeconds = Math.floor(Math.max(0, ms) / 1_000)
  const minutes = Math.floor(totalSeconds / 60)
  const hours = Math.floor(minutes / 60)
  const days = Math.floor(hours / 24)
  if (days > 0) return `${days}d${String(hours % 24).padStart(2, '0')}h`
  if (hours > 0) return `${hours}h${String(minutes % 60).padStart(2, '0')}m`
  if (minutes > 0) return `${minutes}m${String(totalSeconds % 60).padStart(2, '0')}s`
  return `${totalSeconds}s`
}

/** Compact token count: `812`, `18.4k`, `1.3M`. */
function formatTokens(value: number): string {
  if (value < 1_000) return String(value)
  if (value < 1_000_000) return `${Math.round(value / 100) / 10}k`
  return `${Math.round(value / 100_000) / 10}M`
}

/** One compact progress phrase per row, so a status read stays short. */
function describeActivity(entry: ListAgentsEntry): string {
  const parts: string[] = []
  // Whole-second precision means a fresh turn reads as `0s`; that is noise, so
  // a running member below one second reports its position instead.
  if (entry.elapsedMs !== undefined && entry.elapsedMs >= 1_000) parts.push(formatElapsed(entry.elapsedMs))
  if (entry.status === 'running') {
    if (entry.turn === undefined) parts.push('starting')
    else parts.push(`turn ${entry.turn} (${entry.stepOpen === true ? 'step running' : 'between steps'})`)
  } else if (entry.turn !== undefined) {
    parts.push(`turn ${entry.turn}${entry.completed === false ? ' failed' : entry.completed === true ? ' done' : ''}`)
  }
  if (entry.tokens !== undefined) parts.push(`${formatTokens(entry.tokens)} tok`)
  if (entry.contextPercent !== undefined) {
    parts.push(`context ${entry.usedTokens}/${entry.contextWindow} (${entry.contextPercent}%)`)
    if (entry.contextPercent > 35) parts.push('new task: reset idle direct child (isreset=true); related: compact or hand off')
  }
  if (entry.pending !== undefined) parts.push(`${entry.pending} queued`)
  if (entry.tool !== undefined) parts.push(`${entry.toolRunning === true ? 'running' : 'last tool'} ${entry.tool}`)
  if (entry.note !== undefined) parts.push(`“${entry.note}”`)
  return parts.join(' · ')
}

/**
 * Register the `list_agents` tool.
 * @param ctx - context carrying the tool registry, subagent service, and live Agent registry.
 * @returns the registered definition for scoped availability checks.
 */
export function registerListAgents(ctx: Context): ToolDefinition {
  const definition = defineTool({
    name: 'list_agents',
    host: 'independent',
    description:
      'List your entire subagent tree: the root agent and all reachable continuable descendants, including yourself. '
      + 'Shared capacity reports running/limit; do not spawn more agents when capacity is limited. '
      + 'created/totalLimit counts your direct seats; treeCreated/treeLimit counts all descendant seats except the root. '
      + 'Published seats stay occupied even after settlement or failure. Persisted catalog entries count after restart. '
      + 'At either cap, reuse a compatible existing agent with send_message instead of creating another. '
      + 'Each row carries a name, a status, an optional description, and — for members loaded in this process — live '
      + 'progress: elapsed turn time, the current or latest turn number, whether a step is still running, total tokens '
      + 'spent, messages queued for its next step, and what it is doing — the newest tool call, whether that call is '
      + 'still running, and its own latest one-line statement of the work. A row\'s description is the label fixed when that agent was '
      + 'created — its standing role, not its current task, which lives in the conversation you send it. '
      + 'A descendant\'s name is its path from the root, such as reviewer/checker. '
      + 'running means it is working; inactive means no turn is executing; neither indicates task completion, success, or failure. '
      + 'Rows without progress numbers are not loaded, so their progress is unknown rather than zero; reading it would restore '
      + 'an idle conversation, which this call deliberately does not do. '
      + 'corrupt, unsupported, or unavailable means this row\'s own descendants could not be read; the row itself is '
      + 'still a member you can message. You can message any other agent in the subagent tree. '
      + 'While you remain active, you will be notified when a direct child finishes, so do not poll for completion; call this '
      + 'when you must decide what to do next and need to know who is still working, how long they have been at it, or whether '
      + 'they are stuck. '
      + 'Use send_message to continue the conversation.',
    parameters: {},
    // Reading projections is side-effect free and releases every Session handle.
    isConcurrencySafe: () => true,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          running: { type: 'integer', required: true },
          limit: { type: 'integer', required: true },
          /** This caller's cumulative children; always present, even when no cap is configured. */
          created: { type: 'integer', required: true },
          /** Configured `maxTotalDescendants`; absent when the cap is unset. */
          totalLimit: { type: 'integer' },
          treeCreated: { type: 'integer' },
          treeLimit: { type: 'integer' },
          agents: {
            type: 'array', required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                name: { type: 'string', required: true },
                status: { type: 'string', required: true, enum: ['running', 'inactive', 'corrupt', 'unsupported', 'unavailable'] },
                description: { type: 'string' },
                elapsedMs: { type: 'integer' },
                turn: { type: 'integer' },
                stepOpen: { type: 'boolean' },
                tokens: { type: 'integer' },
                usedTokens: { type: 'integer' },
                contextWindow: { type: 'integer' },
                contextPercent: { type: 'number' },
                pending: { type: 'integer' },
                completed: { type: 'boolean' },
                created: { type: 'integer' },
                tool: { type: 'string' },
                toolRunning: { type: 'boolean' },
                note: { type: 'string' },
              },
            },
          },
        },
      },
      render: (_args, value) => {
        // The cumulative line appears only when a cap is configured: without a
        // cap the number carries no decision, and every other deployment would
        // pay a line of noise on each status read.
        const lines = [`Subagent capacity: running=${value.running}, limit=${value.limit}`]
        if (value.totalLimit !== undefined) {
          lines.push(`Subagent budget: created=${value.created}/${value.totalLimit}`
            + ' (occupied direct seats; reuse an existing child when all seats are taken)')
        }
        if (value.treeLimit !== undefined) {
          lines.push(`Subagent tree seats: ${value.treeCreated ?? '?'}/${value.treeLimit} (excluding the root)`)
        }
        for (const entry of value.agents) {
          const activity = describeActivity(entry)
          const budget = entry.created === undefined || value.totalLimit === undefined
            ? ''
            : ` · created ${entry.created}/${value.totalLimit}`
          lines.push(`${entry.name} [${entry.status}]${activity === '' ? '' : ` ${activity}`}${budget}`
            + (entry.description === undefined ? '' : ` — ${entry.description}`))
        }
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    async execute(_args, exec) {
      const parent = exec.agent
      if (!parent) {
        // Non-agent callers have no session whose children could be listed.
        throw new ToolContextUnavailableError('list_agents requires a calling agent (exec.agent was undefined)')
      }
      const root = ctx.subagents.rootOf(parent)
      const entries = await ctx.subagents.listDescendants(root.id, exec.signal)
      const rows = entries
        .map(entry => project(ctx.agents, entry))
        .filter(row => row !== undefined)
      const now = Date.now()
      const probed = await Promise.all(rows.map(async ({ id, row }) => {
        const agent = ctx.agents.get(id)
        return {
          ...row,
          ...await probeActivity(ctx, id, row.status === 'running', now, exec.signal),
          // A cold member never admitted children in this process, so omitting
          // the count says "unknown" instead of a misleading zero.
          ...agent === undefined ? {} : { created: ctx.subagents.budgetOf(agent).created },
        }
      }))
      const budget = ctx.subagents.budgetOf(parent)
      return {
        ...ctx.subagents.capacityOf(parent),
        ...budget,
        ...budget.treeLimit === undefined ? {} : { treeCreated: Math.max(budget.treeCreated ?? 0, entries.length) },
        agents: [
          // The caller is the root here: its own progress needs no reporting.
          { name: ROOT_AGENT_NAME, status: statusOf(ctx.agents, root.id), description: 'root agent' },
          ...probed,
        ],
      }
    },
  })
  ctx.tools.register(definition)
  return definition
}
