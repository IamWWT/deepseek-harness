import { describe, expect, it } from 'vitest'
import { NOTE_MAX_CHARS, foldTail } from '../src/log-tail.ts'

describe('foldTail', () => {
  it('reports an open tool call as running', () => {
    expect(foldTail([
      { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '先看目录结构' }] } } },
      { type: 'tool/call', data: { name: 'bash', callId: 'call-1' } },
    ])).toEqual({ tool: 'bash', toolRunning: true, note: '先看目录结构' })
  })

  it('clears running once the matching result is in the log', () => {
    expect(foldTail([
      { type: 'tool/call', data: { name: 'bash', callId: 'call-1' } },
      { type: 'tool/result', data: { toolCallId: 'call-1' } },
      { type: 'tool/call', data: { name: 'read', callId: 'call-2' } },
      { type: 'tool/result', data: { toolCallId: 'call-2' } },
    ])).toEqual({ tool: 'read', toolRunning: false })
  })

  it('keeps the newest call, not the first one found', () => {
    expect(foldTail([
      { type: 'tool/call', data: { name: 'bash', callId: 'call-1' } },
      { type: 'tool/result', data: { toolCallId: 'call-1' } },
      { type: 'tool/call', data: { name: 'edit', callId: 'call-2' } },
    ])).toEqual({ tool: 'edit', toolRunning: true })
  })

  it('keeps only the newest assistant text and shortens it', () => {
    const long = 'a'.repeat(NOTE_MAX_CHARS + 20)
    const folded = foldTail([
      { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '旧的话' }] } } },
      { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: long }] } } },
    ])
    expect(folded.note).toBeDefined()
    expect(folded.note!.length).toBe(NOTE_MAX_CHARS)
    expect(folded.note!.endsWith('…')).toBe(true)
  })

  it('ignores reasoning blocks and empty text', () => {
    expect(foldTail([
      { type: 'assistant/message', data: { message: { content: [
        { type: 'reasoning', text: '内部推理不应外泄' },
        { type: 'text', text: '   ' },
      ] } } },
    ])).toEqual({})
  })

  it('returns nothing on an empty log', () => {
    expect(foldTail([])).toEqual({})
  })
})
