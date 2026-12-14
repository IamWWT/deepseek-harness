/**
 * Shared messaging, inbox waiting, interruption, and child discovery tools.
 * They perform no lifecycle routing of their own —
 * residency, cold resume, and interrupt authorization belong to the subagent
 * service — and they live apart from the provider-bound
 * `@deepseek-ai/dsh-tool-subagent` instances so multiple delegation tools share
 * one control API.
 *
 * A member's messaging reach is configurable. `reportScope: parent` admits only
 * the direct creator, which is what a worker needs to report upward without
 * gaining the ability to skip a layer; `tree` keeps the coordinator's full
 * reach. The tool list is configurable too, so a worker can be given
 * `send_message` alone instead of the whole coordinator kit.
 * @module @deepseek-ai/dsh-tool-subagent-control
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { defineTool, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { ROOT_AGENT_NAME, SubagentError } from '@deepseek-ai/dsh-subagent'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-agent-team'
import { registerListAgents } from './list-agents.ts'
import { registerWaitAgent } from './wait-agent.ts'
import { reportAlias, reportScopeViolation } from './report-scope.ts'
import type { ReportScope } from './report-scope.ts'

export const name = 'tool-subagent-control'
export const inject = ['tools', 'subagents', 'agents', 'systemPrompt']

/** One optional tool this plugin can register. */
export type ControlTool = 'list_agents' | 'send_message' | 'wait_agent' | 'interrupt_agent'

/** Every control tool, which is what a coordinator gets by default. */
export const ALL_CONTROL_TOOLS: readonly ControlTool[] = ['list_agents', 'send_message', 'wait_agent', 'interrupt_agent']

/** Optional subagent control tools. */
export interface Config {
  /** Register `interrupt_agent`. Defaults to true; false leaves the service API available. */
  interrupt?: boolean
  /**
   * Tools to register. Defaults to every control tool; a worker that only
   * reports upward sets `['send_message']`.
   */
  tools?: ControlTool[]
  /**
   * Who `send_message` may address. `tree` (the default) admits any member,
   * which coordinators need to steer the whole tree; `parent` admits only the
   * direct creator, which is how a worker reports one layer at a time.
   */
  reportScope?: ReportScope
}

/** Loader schema for optional subagent control tools. */
export const Config: z<Config> = z.object({
  interrupt: z.boolean().default(true),
  tools: z.array(z.union(ALL_CONTROL_TOOLS.map(tool => z.const(tool)))).default([...ALL_CONTROL_TOOLS]),
  reportScope: z.union([z.const('parent'), z.const('tree')]).default('tree'),
})

/**
 * Register the shared subagent control and discovery tools.
 * @param ctx - context carrying tools, subagents, live Agents, and prompt assembly.
 * @param config - optional tool registration settings.
 */
export function apply(ctx: Context, config: Config = {}): void {
  const interrupt = config.interrupt !== false
  // Only an explicit `parent` narrows the reach; anything else keeps the
  // coordinator default, so a malformed config cannot silently widen nothing.
  const scope: ReportScope = config.reportScope === 'parent' ? 'parent' : 'tree'
  const enabled = new Set<string>(config.tools ?? ALL_CONTROL_TOOLS)
  if (enabled.has('list_agents')) registerListAgents(ctx)
  if (enabled.has('wait_agent')) registerWaitAgent(ctx)
  if (enabled.has('send_message')) registerSendMessage(ctx, scope)
  ctx.systemPrompt.context({
    name: 'subagent:identity',
    order: ctx.systemPrompt.getContextOrder('SUBAGENT_DELEGATION'),
    required: true,
    interpolate: false,
    text: ({ agent }) => {
      if (agent === undefined) return ''
      try {
        const names = ctx.subagents.namesOf(agent)
        let identity = names.parent === undefined
          ? `You are the root agent. Your name is ${JSON.stringify(names.self)}.`
          : `You are a subagent delegated by agent ${JSON.stringify(names.parent)}.\n`
            + `Your name is ${JSON.stringify(names.self)}.\n`
            + `The root agent of your collaboration tree is ${JSON.stringify(ROOT_AGENT_NAME)}.`
        const guidance: string[] = []
        if (enabled.has('send_message')) {
          guidance.push(scope === 'parent'
            ? ('You may message only the agent that delegated you: '
              + 'send_message({ agent: "parent", message: "..." }). Reports travel one layer at a time; '
              + 'the layer above forwards what the layer above it needs.')
            : 'To message other agents, use send_message({ agent: "<agent-name>", message: "..." }).')
        }
        // Team mode coordinates results through shared tasks, so only plain delegation asks for a report.
        if (enabled.has('send_message') && names.parent !== undefined && ctx.get('agentTeams')?.isEnabled(agent) !== true) {
          guidance.push('When you finish, use send_message to send a self-contained result to the agent that delegated you. '
            + 'Message it as soon as a finding changes what it should do next; sending a message does not end your turn.')
        }
        if (enabled.has('list_agents')) {
          guidance.push('Use list_agents({}) to find your collaborator agents and their names. '
            + 'The same call reports live progress for loaded members: elapsed turn time, turn number, whether a step is '
            + 'still running, tokens spent, and queued messages. Read it when you need to know who is still working or stuck.')
        }
        identity += guidance.length === 0 ? '' : '\n\n' + guidance.join('\n')
        return identity
      } catch (error: unknown) {
        const rootUnavailable = typeof error === 'object' && error !== null
          && 'name' in error && error.name === 'SubagentError'
          && 'code' in error && error.code === 'UNAUTHORIZED'
        if (!rootUnavailable) throw error
        return `Your agent id is ${JSON.stringify(agent.id)}. Your subagent tree root is unavailable. `
          + 'Continue independent work; subagent discovery and messaging require an active root.'
      }
    },
  })
  if (!interrupt || !enabled.has('interrupt_agent')) return
  ctx.tools.register(defineTool({
    name: 'interrupt_agent',
    host: 'independent',
    description:
      'Ask a subagent to stop its current work. This call returns without waiting for it to stop. '
      + 'You can continue a local subagent\'s conversation later with send_message. '
      + 'External executions stop permanently and cannot receive follow-ups. Subagents it started will keep running.',
    parameters: {
      agent: {
        type: 'string',
        required: true,
        description: 'The name of an agent created under you: your direct child or a deeper descendant.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          accepted: { type: 'boolean', required: true },
        },
      },
      render: (args, _value) => [{
        type: 'text',
        text: `interrupt requested for agent ${args.agent}`,
      }],
    },
    async execute(args, exec) {
      const caller = exec.agent
      if (!caller) {
        // Ancestor authority requires an exact live calling agent.
        throw new ToolContextUnavailableError('interrupt_agent requires a calling agent (exec.agent was undefined)')
      }
      const targetId = await ctx.subagents.resolveName(caller, args.agent, exec.signal)
      // The service authorizes the exact live caller against the target's
      // recorded lineage; the tool adds no authority of its own.
      ctx.subagents.interrupt(targetId, { kind: 'ancestor', agent: caller })
      return { accepted: true }
    },
  }))
}

/**
 * Register `send_message` under a fixed reporting reach.
 * @param ctx - context carrying the subagent service.
 * @param scope - `parent` admits the direct creator only; `tree` admits any member.
 */
function registerSendMessage(ctx: Context, scope: ReportScope): void {
  ctx.tools.register(defineTool({
    name: 'send_message',
    host: 'independent',
    description:
      'Send a message to an agent. A working agent receives it at its next step; an idle agent starts a new turn with it. '
      + 'Returns delivery confirmation.'
      + (scope === 'parent' ? ' Your reach is your direct creator only: use the reserved name "parent".' : ''),
    parameters: {
      agent: {
        type: 'string',
        required: true,
        description: scope === 'parent'
          ? 'Reserved name "parent", which resolves to the agent that delegated you. Any other name is refused.'
          : 'The name of another agent in your subagent tree, as shown by list_agents; "parent" is reserved for your '
            + 'direct creator and "lead" for the root.',
      },
      isreset: {
        oneOf: [{ type: 'boolean' }, { type: 'integer', enum: [0, 1] }],
        description: 'True or 1 clears previous context of an idle direct child before its next task. Above 35% use reset for unrelated work. For related work compact first or include a full handoff. Omit to continue.',
      },
      message: {
        type: 'string',
        required: true,
        description: 'The message to deliver to the agent.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          messageId: { type: 'string', required: true },
        },
      },
      render: (args, _value) => [{
        type: 'text',
        text: `message delivered to agent ${args.agent}`,
      }],
    },
    async execute(args, exec) {
      const sender = exec.agent
      if (!sender) {
        throw new ToolContextUnavailableError('send_message requires a calling agent (exec.agent was undefined)')
      }
      const names = ctx.subagents.namesOf(sender)
      const requested = reportAlias(names.parent, args.agent)
      if (requested === undefined) {
        // Only the root has no creator; it has nobody above to report to.
        throw new SubagentError('this agent is the tree root and has no direct creator to report to', 'UNAUTHORIZED')
      }
      const targetId = await ctx.subagents.resolveName(sender, requested, exec.signal)
      // Resolve the creator separately: the requested name may be a path that
      // happens to reach the same id, and the scope check must compare ids.
      const parentId = names.parent === undefined
        ? undefined
        : await ctx.subagents.resolveName(sender, names.parent, exec.signal)
      const violation = reportScopeViolation({
        scope,
        ...names.parent === undefined ? {} : { parentName: names.parent },
        targetId,
        ...parentId === undefined ? {} : { parentId },
      })
      if (violation !== undefined) throw new SubagentError(violation, 'UNAUTHORIZED')
      const message: ContentBlock[] = [{ type: 'text', text: args.message }]
      const messageId = await ctx.subagents.sendMessage(sender, targetId, message, {
        signal: exec.signal,
        ...args.isreset === true || args.isreset === 1 ? { isreset: true } : {},
      })
      return { messageId }
    },
  }))
}
