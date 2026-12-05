/**
 * Tool operation orchestration over session-query service capabilities.
 *
 * @module @deepseek-ai/dsh-tool-session-query/operations
 */

import type { Context } from '@deepseek-ai/cordis'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionId } from '@deepseek-ai/dsh-session'
import {
  SessionQueryError,
  type SessionEventMetadataFilter,
  type SessionEventSearchPage,
  type SessionEventSurface,
  type SessionRecord,
  type SessionResultFilter,
  type SessionSearchCursor,
  type SessionSearchHit,
  type SessionSearchPage,
} from '@deepseek-ai/dsh-session-query'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { SEARCH_ANSWER_DEADLINE_MS, SEARCH_TITLE_READ_LIMIT } from './budget.ts'
import { toolInput } from './input.ts'
import { presentation } from './presentation.ts'
import { serviceBoundary } from './service-boundary.ts'
import { workspaceAccess } from './workspace-access.ts'

type SessionSearchArgs = Parameters<typeof toolInput.buildSessionFilters>[0]

interface EventSearchArgs {
  session_id?: string
  query: string
  seq_from?: number
  seq_to?: number
  time_from?: string
  time_to?: string
  event_types?: string[]
  surfaces?: SessionEventSurface[]
}

interface SessionTargetArgs {
  session_id?: string
}

interface EventTargetArgs extends SessionTargetArgs {
  seq: number
}

interface EventReadArgs extends EventTargetArgs {
  before?: number
  after?: number
}

interface SearchCollection<T> {
  readonly items: T[]
  readonly capped: boolean
  readonly partial: boolean
  /** Matching sources the provider had to skip because their log was unreadable. */
  readonly skippedUnreadable: number
}

async function executeSessionSearch(
  ctx: Context,
  args: SessionSearchArgs,
  exec: ToolRunContext,
  maxResults: number,
  indexBudgetMs: number,
): Promise<string> {
  const caller = workspaceAccess.callerOf(exec, ctx)
  const titleLimit = SEARCH_TITLE_READ_LIMIT
  const cwd = caller.header.cwd
  if (cwd === undefined) {
    throw new HarnessError(
      'cross-session search is unavailable because the caller session has no workspace',
      'SESSION_QUERY_TOOL_UNAUTHORIZED',
    )
  }
  const query = toolInput.normalizeQuery(args.query)
  const sessionFilters = toolInput.buildSessionFilters(args)
  const eventFilters = toolInput.buildEventFilters({
    seqFrom: args.event_seq_from,
    seqTo: args.event_seq_to,
    timeFrom: args.event_time_from,
    timeTo: args.event_time_to,
    eventTypes: args.event_types,
    surfaces: args.event_surfaces,
  })
  const requestedParentIds = toolInput.materializeParentSessionIds(args.parent_session_ids)
  if (requestedParentIds !== undefined || args.include_root_sessions === true) {
    const authorizedParentIds = requestedParentIds === undefined
      ? new Set<SessionId>()
      : await workspaceAccess.authorizeSessionIds(ctx, caller, requestedParentIds, exec.signal)
    const parentValues: Array<SessionId | null> = requestedParentIds
      ?.filter(id => authorizedParentIds.has(id)) ?? []
    if (args.include_root_sessions === true) parentValues.push(null)
    if (parentValues.length === 0) {
      return presentation.formatSessionSearch(
        { items: [], capped: false, partial: false, skippedUnreadable: 0 },
        new Map(),
        new Set(),
        titleLimit,
      )
    }
    sessionFilters.push({ kind: 'parent', values: parentValues })
  }
  sessionFilters.push({ kind: 'cwd', values: [cwd] })
  // Two nested bounds. The answer deadline covers the whole call, including
  // paging, so a slow provider can never reach the declared tool deadline; the
  // warm-up budget is clamped into what is left of it, so neither bound can
  // starve or overrun the other. And the warm-up budget is shared across pages
  // rather than reset per page: continuing the warm-up between pages would
  // commit rows and move the index generation, which invalidates the cursor the
  // next page needs.
  const answerDeadline = Date.now() + SEARCH_ANSWER_DEADLINE_MS
  const indexDeadline = Math.min(Date.now() + indexBudgetMs, answerDeadline)
  const collected = await collectPages(
    maxResults,
    exec.signal,
    searchPage(ctx, exec.signal, {
      query,
      sessionFilters,
      eventFilters,
      maxResults,
      indexDeadline,
    }),
    hit => hit.header.id !== caller.id && workspaceAccess.recordAuthorized(hit, caller),
    answerDeadline,
  )

  const parentIds = collected.items
    .map(hit => hit.header.parentSession)
    .filter((id): id is SessionId => id !== undefined)
  const authorizedParents = await workspaceAccess.authorizeSessionIds(ctx, caller, parentIds, exec.signal)
  // Bound the per-hit title reads by render order: ranking puts the strongest
  // hits first, so the titles a caller is most likely to need are the ones
  // read, and every later hit still renders (with a placeholder naming its
  // session) instead of disappearing.
  const titles = await workspaceAccess.readTitles(
    ctx,
    caller,
    collected.items.slice(0, titleLimit).map(hit => hit.header.id),
    exec.signal,
  )
  return presentation.formatSessionSearch(collected, titles, authorizedParents, titleLimit)
}

async function executeEventSearch(
  ctx: Context,
  args: EventSearchArgs,
  exec: ToolRunContext,
  maxResults: number,
): Promise<string> {
  const caller = workspaceAccess.callerOf(exec, ctx)
  const sessionId = workspaceAccess.targetId(args, caller)
  await workspaceAccess.authorizeTarget(ctx, caller, sessionId, exec.signal)
  const query = toolInput.normalizeQuery(args.query)
  const range = toolInput.sequenceRange(args.seq_from, args.seq_to)
  if (sessionId === caller.id) {
    const stepStartSeq = caller.boundary.lastStepStartSeq
    // `null` (no step started yet) caps the range to a degenerate `to` the
    // filter validation rejects — the loop never runs tools outside a step.
    range.to = Math.min(range.to ?? Number.MAX_SAFE_INTEGER, (stepStartSeq ?? 0) - 1)
  }
  const title = await workspaceAccess.readTitle(ctx, caller, sessionId, exec.signal)
  if (range.from !== undefined && range.to !== undefined && range.from > range.to) {
    return presentation.formatEventSearch(
      sessionId,
      title,
      { items: [], capped: false, partial: false, skippedUnreadable: 0 },
    )
  }
  const filters = toolInput.buildEventFilters({
    seqFrom: range.from,
    seqTo: range.to,
    timeFrom: args.time_from,
    timeTo: args.time_to,
    eventTypes: args.event_types,
    surfaces: args.surfaces,
  })
  const collected = await collectPages(
    maxResults,
    exec.signal,
    async (cursor): Promise<SessionEventSearchPage> => {
      const page = await serviceBoundary.call(ctx, exec.signal, 'event search', () =>
        ctx.sessionQuery.searchEvents({
          sessionId,
          query,
          filters,
          ...cursor === undefined ? {} : { cursor },
        }, { signal: exec.signal }))
      workspaceAccess.assertObservedTargetAuthorized(caller, sessionId, page.session)
      return page
    },
    () => true,
  )
  return presentation.formatEventSearch(sessionId, title, collected)
}

async function executeSessionTrace(
  ctx: Context,
  args: SessionTargetArgs,
  exec: ToolRunContext,
): Promise<string> {
  const caller = workspaceAccess.callerOf(exec, ctx)
  const sessionId = workspaceAccess.targetId(args, caller)
  await workspaceAccess.authorizeTarget(ctx, caller, sessionId, exec.signal)
  const trace = await serviceBoundary.call(ctx, exec.signal, 'session lineage trace', () =>
    ctx.sessionQuery.traceSession(sessionId, exec.signal))
  workspaceAccess.assertObservedTargetAuthorized(caller, sessionId, trace.target.header)

  const ancestors: SessionRecord[] = []
  let ancestorBoundary = false
  for (const ancestor of trace.ancestors) {
    if (!workspaceAccess.recordAuthorized(ancestor, caller)) {
      ancestorBoundary = true
      break
    }
    ancestors.push(ancestor)
  }
  if (ancestors.length === trace.ancestors.length && !trace.complete) ancestorBoundary = true
  const descendants = workspaceAccess.authorizeDescendants(trace.descendants, caller)
  // Bound the lineage title reads like the hit list: a deep tree otherwise
  // reads one log per node. Visible order decides which titles are read.
  const titleLimit = SEARCH_TITLE_READ_LIMIT
  const visibleIds = [
    trace.target.header.id,
    ...ancestors.map(record => record.header.id),
    ...workspaceAccess.descendantIds(descendants),
  ]
  const titles = await workspaceAccess.readTitles(
    ctx,
    caller,
    visibleIds.slice(0, titleLimit),
    exec.signal,
  )
  return presentation.formatSessionTrace(trace, ancestors, ancestorBoundary, descendants, titles, titleLimit)
}

async function executeEventTrace(
  ctx: Context,
  args: EventTargetArgs,
  exec: ToolRunContext,
): Promise<string> {
  toolInput.assertNonNegativeSafeInteger('seq', args.seq)
  const seq = SessionSeq(args.seq)
  const caller = workspaceAccess.callerOf(exec, ctx)
  const sessionId = workspaceAccess.targetId(args, caller)
  await workspaceAccess.authorizeTarget(ctx, caller, sessionId, exec.signal)
  const trace = await serviceBoundary.call(ctx, exec.signal, 'event trace', () =>
    ctx.sessionQuery.traceEvent({ sessionId, seq }, exec.signal))
  workspaceAccess.assertObservedTargetAuthorized(caller, sessionId, trace.session)
  const title = await workspaceAccess.readTitle(ctx, caller, sessionId, exec.signal)
  return presentation.formatEventTrace(sessionId, title, trace)
}

async function executeEventRead(
  ctx: Context,
  args: EventReadArgs,
  exec: ToolRunContext,
): Promise<string> {
  toolInput.assertNonNegativeSafeInteger('seq', args.seq)
  const seq = SessionSeq(args.seq)
  if (args.before !== undefined) toolInput.assertNonNegativeSafeInteger('before', args.before)
  if (args.after !== undefined) toolInput.assertNonNegativeSafeInteger('after', args.after)
  const caller = workspaceAccess.callerOf(exec, ctx)
  const sessionId = workspaceAccess.targetId(args, caller)
  await workspaceAccess.authorizeTarget(ctx, caller, sessionId, exec.signal)
  const window = await serviceBoundary.call(ctx, exec.signal, 'event read', () =>
    ctx.sessionQuery.readEvent({
      sessionId,
      seq,
      ...args.before === undefined ? {} : { before: args.before },
      ...args.after === undefined ? {} : { after: args.after },
    }, exec.signal))
  workspaceAccess.assertObservedTargetAuthorized(caller, sessionId, window.session)
  const title = await workspaceAccess.readTitle(ctx, caller, sessionId, exec.signal)
  return presentation.formatEventRead(sessionId, title, window)
}

/**
 * Build the page reader for one cross-session search call.
 *
 * It asks for a page as large as the answer cap instead of the provider's
 * default page size, because every page re-observes the corpus and a default
 * page of 20 makes a 100-hit answer pay that observation five extra times. A
 * provider whose own `maxLimit` is smaller rejects the request limit; that is
 * the one recoverable rejection here, and it is retried without a limit so a
 * smaller deployment still answers instead of failing.
 * @param ctx - the owning context.
 * @param signal - caller cancellation.
 * @param request - the normalized request plus its call-wide warm-up deadline.
 * @returns a reader that yields one page per call.
 */
function searchPage(
  ctx: Context,
  signal: AbortSignal,
  request: {
    readonly query: string
    readonly sessionFilters: readonly SessionResultFilter[]
    readonly eventFilters: readonly SessionEventMetadataFilter[]
    readonly maxResults: number
    readonly indexDeadline: number
  },
): (cursor?: SessionSearchCursor) => Promise<SessionSearchPage<SessionSearchHit>> {
  let requestLimit: number | undefined = request.maxResults
  const read = async (cursor: SessionSearchCursor | undefined): Promise<SessionSearchPage<SessionSearchHit>> => {
    try {
      return await serviceBoundary.call(ctx, signal, 'session search', () =>
        ctx.sessionQuery.searchSessions({
          query: request.query,
          sessionFilters: request.sessionFilters,
          eventFilters: request.eventFilters,
          ...requestLimit === undefined ? {} : { limit: requestLimit },
          ...cursor === undefined ? {} : { cursor },
        }, { signal, indexBudgetMs: Math.max(0, request.indexDeadline - Date.now()) }))
    } catch (error: unknown) {
      if (requestLimit !== undefined
        && cursor === undefined
        && error instanceof SessionQueryError
        && error.code === 'SESSION_QUERY_INVALID_LIMIT') {
        requestLimit = undefined
        return read(undefined)
      }
      throw error
    }
  }
  return read
}

async function collectPages<T>(
  maxResults: number,
  signal: AbortSignal,
  request: (cursor?: SessionSearchCursor) => Promise<{
    readonly items: readonly T[]
    readonly nextCursor?: SessionSearchCursor
    readonly partial?: boolean
    readonly skippedUnreadable?: number
  }>,
  accept: (item: T) => boolean,
  deadline?: number,
): Promise<SearchCollection<T>> {
  const items: T[] = []
  const seen = new Set<SessionSearchCursor>()
  let cursor: SessionSearchCursor | undefined
  let partial = false
  let skippedUnreadable = 0
  // One page boundary can go stale on its own: the corpus genuinely moved
  // between two pages (a live session appended an event, a source was
  // repaired), which invalidates the cursor the next page needs. Discarding
  // the collected prefix and re-collecting from page one is the contract the
  // cursor documents; a second staleness in the same call is not retried, so
  // a churning corpus fails instead of looping.
  let restarted = false
  let fetched = false
  while (true) {
    signal.throwIfAborted()
    // Stop paging at the call's soft deadline and answer with what is already
    // here. The first page always runs: with nothing collected there is no
    // answer at all, and the warm-up budget has already kept the call short.
    if (fetched && deadline !== undefined && Date.now() >= deadline) {
      return { items, capped: false, partial: true, skippedUnreadable }
    }
    let page: {
      readonly items: readonly T[]
      readonly nextCursor?: SessionSearchCursor
      readonly partial?: boolean
      readonly skippedUnreadable?: number
    }
    try {
      page = await request(cursor)
    } catch (error: unknown) {
      if (!restarted
        && cursor !== undefined
        && error instanceof SessionQueryError
        && error.code === 'SESSION_QUERY_STALE_CURSOR') {
        restarted = true
        items.length = 0
        seen.clear()
        cursor = undefined
        partial = false
        skippedUnreadable = 0
        continue
      }
      throw error
    }
    signal.throwIfAborted()
    fetched = true
    if (page.partial === true) partial = true
    // The provider reports skipped sources per page; a restarted collection has
    // already dropped the earlier pages, so the accumulator restarts with them.
    skippedUnreadable = Math.max(skippedUnreadable, page.skippedUnreadable ?? 0)
    for (const item of page.items) {
      if (!accept(item)) continue
      if (items.length === maxResults) {
        return { items, capped: true, partial, skippedUnreadable }
      }
      items.push(item)
    }
    if (page.nextCursor === undefined) return { items, capped: false, partial, skippedUnreadable }
    if (seen.has(page.nextCursor)) {
      throw new SessionQueryError(
        'session-search provider repeated a continuation cursor',
        'SESSION_QUERY_INVALID_CURSOR',
      )
    }
    seen.add(page.nextCursor)
    cursor = page.nextCursor
  }
}

/** Five model-facing session-query operation implementations. */
export const operations = {
  executeSessionSearch,
  executeEventSearch,
  executeSessionTrace,
  executeEventTrace,
  executeEventRead,
}
