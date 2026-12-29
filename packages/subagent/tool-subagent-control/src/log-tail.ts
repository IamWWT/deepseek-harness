/**
 * Read a member's log tail for what it is doing right now.
 *
 * Turn and token counters answer "is it moving"; they cannot answer "doing
 * what". The newest tool call and the model's own latest sentence do. The scan
 * is backwards and single-pass: a result appears after the call it settles, so
 * seeing results first makes "still running" cheap without indexing the log.
 * @module @deepseek-ai/dsh-tool-subagent-control/log-tail
 */

/** Longest progress note kept; a status line must stay scannable. */
export const NOTE_MAX_CHARS = 90

/** The part of an event this fold reads; any extra fields are ignored. */
export interface LogEvent {
  readonly type: string
  readonly data?: unknown
}

/** What the tail says the member is doing. */
export interface TailActivity {
  /** Newest tool name in the log. */
  readonly tool?: string
  /** Whether that call has no result yet. */
  readonly toolRunning?: boolean
  /** The member's latest assistant text, collapsed and shortened. */
  readonly note?: string
}

/** Collapse whitespace and cut a note to one short line. */
function summarizeNote(text: string): string | undefined {
  const flat = text.replace(/\s+/g, ' ').trim()
  if (flat === '') return undefined
  return flat.length <= NOTE_MAX_CHARS ? flat : `${flat.slice(0, NOTE_MAX_CHARS - 1)}…`
}

/**
 * Fold the newest tool call and the newest assistant sentence.
 * @param events - the member's immutable event log.
 * @returns the activity fields that the log actually carries.
 */
export function foldTail(events: readonly LogEvent[]): TailActivity {
  const settled = new Set<string>()
  let call: { name: string; callId?: string } | undefined
  let note: string | undefined
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index] as LogEvent
    const data = typeof event.data === 'object' && event.data !== null
      ? event.data as Record<string, unknown>
      : undefined
    if (call === undefined) {
      if (event.type === 'tool/result') {
        if (typeof data?.toolCallId === 'string') settled.add(data.toolCallId)
        continue
      }
      if (event.type === 'tool/call') {
        if (typeof data?.name === 'string') {
          call = { name: data.name, ...typeof data.callId === 'string' ? { callId: data.callId } : {} }
        }
        continue
      }
    }
    if (note === undefined && event.type === 'assistant/message') {
      const message = data?.message as { content?: unknown } | undefined
      const content = message?.content
      if (Array.isArray(content)) {
        for (let block = content.length - 1; block >= 0; block -= 1) {
          const item = content[block] as { type?: unknown; text?: unknown } | undefined
          if (item?.type === 'text' && typeof item.text === 'string') {
            note = summarizeNote(item.text)
            if (note !== undefined) break
          }
        }
      }
    }
    if (call !== undefined && note !== undefined) break
  }
  return {
    ...call === undefined ? {} : { tool: call.name },
    ...call?.callId === undefined ? {} : { toolRunning: !settled.has(call.callId) },
    ...note === undefined ? {} : { note },
  }
}
