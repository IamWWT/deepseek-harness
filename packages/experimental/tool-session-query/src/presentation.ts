/**
 * Model text rendering and generic tool-call presentation.
 *
 * @module @deepseek-ai/dsh-tool-session-query/presentation
 */

import {
  extractSessionEventText,
  type SessionEventSearchHit,
  type SessionEventTraceObservation,
  type SessionEventWindow,
  type SessionLineageTrace,
  type SessionRecord,
  type SessionSearchHit,
} from '@deepseek-ai/dsh-session-query'
import type {
  SessionEvent,
  SessionId,
} from '@deepseek-ai/dsh-session'
import type { GenericCallView } from '@deepseek-ai/dsh-tools'
import { workspaceAccess } from './workspace-access.ts'

type TitleView = Awaited<ReturnType<typeof workspaceAccess.readTitle>>
type CompleteTitleMap = Awaited<ReturnType<typeof workspaceAccess.readTitles>>
type AuthorizedDescendants = ReturnType<typeof workspaceAccess.authorizeDescendants>

interface SearchCollection<T> {
  readonly items: T[]
  readonly capped: boolean
  /** The provider stopped corpus warm-up at its budget; matches are a subset. */
  readonly partial: boolean
  /** Matching sources the provider had to skip because their log was unreadable. */
  readonly skippedUnreadable: number
}

/**
 * The note printed when a search had to skip unreadable sources.
 *
 * It is a separate sentence, never folded into the trailer line: consumers parse
 * that line's exact shape, and the count means something different from either
 * of its two fields. `results are otherwise complete` is only claimed when the
 * warm-up itself finished, because a partial answer has a second reason to be
 * short.
 * @param skipped - how many matching sources could not be read.
 * @param partial - whether the warm-up also stopped early.
 * @returns the note, or an empty list when nothing was skipped.
 */
function skippedNote(skipped: number, partial: boolean): string[] {
  if (skipped === 0) return []
  const subject = skipped === 1
    ? '1 source could not be read and was skipped'
    : `${skipped} sources could not be read and were skipped`
  return ['', partial ? `${subject}.` : `${subject}; results are otherwise complete.`]
}

/**
 * The one wording that keeps a budgeted answer honest: a partial page may omit
 * a real match, so it must never be presented as a complete "no matches" or as
 * a full result list.
 */
const PARTIAL_WARNING =
  'Index warm-up is still in progress (partial): this answer covers only the already-indexed part of '
  + 'the workspace history, so a match may be missing. Run the same search again to continue indexing.'

/**
 * The honest empty answer of a budgeted warm-up. The unqualified
 * {@link formatEmptySessionSearch} claim would contradict the warning printed
 * right after it.
 */
const PARTIAL_EMPTY_SESSION_SEARCH =
  'No prior session matches found in the already-indexed part of the workspace history (partial). '
  + 'Run the same search again to continue indexing.'

/** The event-scope counterpart of {@link PARTIAL_EMPTY_SESSION_SEARCH}. */
const PARTIAL_EMPTY_EVENT_SEARCH =
  'No prior event matches found in the already-indexed part of this session history (partial). '
  + 'Run the same search again to continue indexing.'

/**
 * Title rendered for a hit whose title was not read because the answer hit
 * {@link SEARCH_TITLE_READ_LIMIT}; it names the session so the model can read
 * that one title itself when it matters.
 * @param sessionId - the hit's session id.
 * @returns the placeholder title text.
 */
function truncatedTitle(sessionId: SessionId): string {
  return `（未取标题，见 ${sessionId}）`
}

/**
 * Render the trailer that states, in one machine-readable line, how complete
 * this answer is.
 *
 * Both facts are always printed, complete or not, because an absent marker is
 * indistinguishable from a complete answer: a caller that had to infer
 * completeness from prose would sooner or later treat a truncated answer as
 * final. `partial` is the same word the page field and the prose warning use,
 * so one vocabulary covers the contract; `true` means the index warm-up stopped
 * at its budget and a match may still be missing, so searching again is
 * worthwhile. `truncated` is derived from the hit count, never asserted.
 * @param collected - the collection that was rendered.
 * @param limit - how many hit titles the call was allowed to read.
 * @returns the trailing marker line.
 */
function answerTrailer(collected: SearchCollection<unknown>, limit: number): string {
  const read = Math.min(collected.items.length, limit)
  return `partial: ${collected.partial} | titles_read: ${read} (truncated: ${collected.items.length > limit})`
}

interface SessionSearchCallArgs {
  readonly query: string
}

interface EventSearchCallArgs {
  readonly query: string
}

interface SessionTargetCallArgs {
  readonly session_id?: string
}

interface EventTargetCallArgs extends SessionTargetCallArgs {
  readonly seq: number
}

function formatSessionSearch(
  collected: SearchCollection<SessionSearchHit>,
  titles: CompleteTitleMap,
  authorizedParents: ReadonlySet<SessionId>,
  titleLimit: number,
): string {
  if (collected.items.length === 0) {
    const empty = collected.partial ? PARTIAL_EMPTY_SESSION_SEARCH : formatEmptySessionSearch()
    // The trailer is part of every session-search answer, so its absence never
    // has to be interpreted: an empty answer read zero titles and truncated
    // nothing.
    return [
      empty,
      ...skippedNote(collected.skippedUnreadable, collected.partial),
      '',
      answerTrailer(collected, titleLimit),
    ].join('\n')
  }
  const lines = [`Session search results (${collected.items.length}):`]
  for (const [index, hit] of collected.items.entries()) {
    const parent = hit.header.parentSession === undefined
      ? 'root'
      : authorizedParents.has(hit.header.parentSession)
        ? hit.header.parentSession
        : '[outside workspace]'
    const availability = [
      hit.live ? 'live' : undefined,
      hit.persisted ? 'persisted' : undefined,
    ].filter((value): value is string => value !== undefined).join(', ') || 'unavailable'
    lines.push(
      '',
      `${index + 1}. Session ${hit.header.id} — ${index < titleLimit
        ? workspaceAccess.titleText(titles.get(hit.header.id))
        : truncatedTitle(hit.header.id)}`,
      `   Created: ${formatTime(hit.header.createdAt)}`,
      `   Parent: ${parent}`,
      `   Availability: ${availability}`,
      `   Best match: seq ${hit.bestMatch.seq} | ${hit.bestMatch.type} | ${hit.bestMatch.surface} | ${formatTime(hit.bestMatch.time)}`,
      `   Snippet: ${hit.bestMatch.snippet}`,
    )
  }
  if (collected.capped) {
    lines.push('', 'Result cap reached. Narrow the query or add filters to find additional matches.')
  }
  if (collected.partial) lines.push('', PARTIAL_WARNING)
  lines.push(...skippedNote(collected.skippedUnreadable, collected.partial))
  lines.push('', answerTrailer(collected, titleLimit))
  return lines.join('\n')
}

function formatEmptySessionSearch(): string {
  return 'No prior session matches found.'
}

function formatEventSearch(
  sessionId: SessionId,
  title: TitleView,
  collected: SearchCollection<SessionEventSearchHit>,
): string {
  const lines = [`Session ${sessionId} — ${workspaceAccess.titleText(title)}`]
  if (collected.items.length === 0) {
    if (collected.partial) return `${lines.join('\n')}\n\n${PARTIAL_EMPTY_EVENT_SEARCH}`
    lines.push('', 'No prior event matches found.')
    return lines.join('\n')
  }
  lines.push('', `Event search results (${collected.items.length}):`)
  for (const [index, hit] of collected.items.entries()) {
    lines.push(
      `${index + 1}. seq ${hit.seq} | ${hit.type} | ${hit.surface} | ${formatTime(hit.time)}`,
      `   Snippet: ${hit.snippet}`,
    )
  }
  if (collected.capped) {
    lines.push('', 'Result cap reached. Narrow the query or add filters to find additional matches.')
  }
  if (collected.partial) lines.push('', PARTIAL_WARNING)
  return lines.join('\n')
}

function formatSessionTrace(
  trace: SessionLineageTrace,
  ancestors: readonly SessionRecord[],
  ancestorBoundary: boolean,
  descendants: AuthorizedDescendants,
  titles: CompleteTitleMap,
  titleLimit: number,
): string {
  // Every visible lineage node needs its own title read, so a deep tree costs
  // one log read per node. Bound those reads by visible position — target,
  // then nearest ancestor outward, then descendants in visit order — and render
  // the same placeholder the hit list uses for everything past the limit.
  //
  // One rule decides all three facts: a node's *first visible position*. It
  // decides the placeholder, whether the answer reports truncation, and which
  // ids were read, so no defensive path can disagree with the rendered rows.
  const visible = [
    trace.target.header.id,
    ...ancestors.map(record => record.header.id),
    ...workspaceAccess.descendantIds(descendants),
  ]
  const read = new Set<SessionId>()
  const titleAt = (position: number, id: SessionId): string => {
    if (position >= titleLimit) return truncatedTitle(id)
    read.add(id)
    return workspaceAccess.titleText(titles.get(id))
  }

  const lines = [
    `Session ${trace.target.header.id} — ${titleAt(0, trace.target.header.id)}`,
    `Created: ${formatTime(trace.target.header.createdAt)}`,
    `Availability: ${availabilityText(trace.target)}`,
    '',
    'Ancestors (nearest first):',
  ]
  if (ancestors.length === 0 && !ancestorBoundary) lines.push('- none (target is a root session)')
  for (const [offset, record] of ancestors.entries()) {
    lines.push(`- ${record.header.id} — ${titleAt(1 + offset, record.header.id)} | ${formatTime(record.header.createdAt)} | ${availabilityText(record)}`)
  }
  if (ancestorBoundary) lines.push('- [outside workspace boundary]')
  lines.push('', 'Descendants:')
  if (descendants.length === 0) lines.push('- none')
  else renderDescendants(lines, descendants, titleAt, 1 + ancestors.length)
  lines.push(
    '',
    `titlesTruncated: ${visible.length > titleLimit} | titles_read: ${read.size}`,
  )
  return lines.join('\n')
}

function renderDescendants(
  lines: string[],
  nodes: AuthorizedDescendants,
  titleAt: (position: number, id: SessionId) => string,
  startPosition: number,
): void {
  let position = startPosition
  for (const { node, depth } of workspaceAccess.visitDescendants(nodes)) {
    const indent = '  '.repeat(depth)
    if (node === null) {
      lines.push(`${indent}- [outside workspace subtree]`)
      continue
    }
    const id = node.record.header.id
    lines.push(`${indent}- ${id} — ${titleAt(position, id)} | ${formatTime(node.record.header.createdAt)} | ${availabilityText(node.record)}`)
    position += 1
  }
}

function formatEventTrace(
  sessionId: SessionId,
  title: TitleView,
  trace: SessionEventTraceObservation,
): string {
  return [
    `Session ${sessionId} — ${workspaceAccess.titleText(title)}`,
    `Target: seq ${trace.target.seq} | ${trace.target.type} | ${trace.target.surface} | ${formatTime(trace.target.time)}`,
    `Replaced by: ${trace.replacedBy ?? 'none'}`,
    `Replacement chain: ${seqList(trace.replacementChain)}`,
    `Events replaced by target: ${seqList(trace.replacedEventSeqs)}`,
    `Events cited directly as sources: ${seqList(trace.sourceEventSeqs)}`,
    `Direct derived events: ${seqList(trace.derivedEventSeqs)}`,
  ].join('\n')
}

function formatEventRead(
  sessionId: SessionId,
  title: TitleView,
  window: SessionEventWindow,
): string {
  const before = window.events.filter(event => event.seq < window.target.seq)
  const after = window.events.filter(event => event.seq > window.target.seq)
  const lines = [
    `Session ${sessionId} — ${workspaceAccess.titleText(title)}`,
    `Target event seq ${window.target.seq}:`,
    '```json',
    JSON.stringify(window.target, null, 2),
    '```',
  ]
  if (before.length > 0) {
    lines.push('', 'Before:')
    for (const event of before) lines.push(formatNeighbor(event))
  }
  if (after.length > 0) {
    lines.push('', 'After:')
    for (const event of after) lines.push(formatNeighbor(event))
  }
  return lines.join('\n')
}

function formatNeighbor(event: SessionEvent): string {
  const text = extractSessionEventText(event)
  return `- seq ${event.seq} | ${event.type} | ${formatTime(event.time)}`
    + (text.length === 0 ? ' | (no semantic text)' : `\n  ${text.replaceAll('\n', '\n  ')}`)
}

function availabilityText(record: SessionRecord): string {
  return [
    record.live ? 'live' : undefined,
    record.persisted ? 'persisted' : undefined,
  ].filter((value): value is string => value !== undefined).join(', ') || 'unavailable'
}

function seqList(values: readonly number[]): string {
  return values.length === 0 ? 'none' : values.join(', ')
}

function formatTime(value: number): string {
  return new Date(value).toISOString()
}

function presentSessionSearchCall(args: SessionSearchCallArgs): GenericCallView {
  return { card: 'generic', kind: 'search', title: 'Search prior sessions', rawInput: args.query }
}

function presentEventSearchCall(args: EventSearchCallArgs): GenericCallView {
  return { card: 'generic', kind: 'search', title: 'Search session events', rawInput: args.query }
}

function presentSessionTraceCall(args: SessionTargetCallArgs): GenericCallView {
  return {
    card: 'generic',
    kind: 'read',
    title: args.session_id === undefined ? 'Trace current session' : `Trace session ${args.session_id}`,
    ...args.session_id === undefined ? {} : { rawInput: args.session_id },
  }
}

function presentEventTargetCall(
  action: string,
  args: EventTargetCallArgs,
): GenericCallView {
  return {
    card: 'generic',
    kind: 'read',
    title: `${action} ${args.seq}`,
    rawInput: {
      ...args.session_id === undefined ? {} : { session_id: args.session_id },
      seq: args.seq,
    },
  }
}

/** Text output and call-card presentation for every session-query tool. */
export const presentation = {
  formatSessionSearch,
  formatEmptySessionSearch,
  formatEventSearch,
  formatSessionTrace,
  formatEventTrace,
  formatEventRead,
  presentSessionSearchCall,
  presentEventSearchCall,
  presentSessionTraceCall,
  presentEventTargetCall,
}
