/**
 * Reporting reach for `send_message`.
 *
 * Kept as pure functions so the policy can be tested without booting a tree.
 * The rule is deliberately id-based: a name is only a transport, and a path
 * alias must never widen the reach that the configured scope allows.
 * @module @deepseek-ai/dsh-tool-subagent-control/report-scope
 */

/** Who a member may address with `send_message`. */
export type ReportScope = 'parent' | 'tree'

/** Reserved agent name that always means "the agent that delegated me". */
export const PARENT_ALIAS = 'parent'

/**
 * Resolve the reserved `parent` alias against the caller's creator name.
 * @param parentName - the caller's direct creator, absent for the root.
 * @param requested - raw `agent` argument from the model.
 * @returns the name to resolve, or `undefined` when the caller has no creator.
 */
export function reportAlias(parentName: string | undefined, requested: string): string | undefined {
  const trimmed = requested.trim()
  if (trimmed !== PARENT_ALIAS) return trimmed
  return parentName
}

/**
 * Decide whether a resolved target violates the configured reach.
 * @param input - scope, the caller's creator name and id, and the resolved target id.
 * @returns a refusal message, or `undefined` when the target is admitted.
 */
export function reportScopeViolation(input: {
  readonly scope: ReportScope
  readonly parentName?: string
  readonly parentId?: string
  readonly targetId: string
}): string | undefined {
  if (input.scope === 'tree') return undefined
  if (input.parentId !== undefined && input.targetId === input.parentId) return undefined
  const creator = input.parentName === undefined ? '' : ` (${JSON.stringify(input.parentName)})`
  return `report scope is "parent": this agent may message only its direct creator${creator}; `
    + 'send the report to "parent" and let that layer forward it'
}
