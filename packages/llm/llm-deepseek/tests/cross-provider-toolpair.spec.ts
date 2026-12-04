/** Cross-provider assistant turns: a tool-call stored before its text must still close with `tool_use`.
 * Messages rejects `messages.N.M: 'tool_use' ids were found without 'tool_result' blocks immediately
 * after` when a `tool_use` block is not the final block of its assistant turn, so history produced by
 * another adapter (`llm-pi-ai`, source `goai/kimi-k3.1-pro`) must be normalized on the wire only.
 * The block orders below are the ones stored in session 791903be at seq 71, 562 and 805.
 */
import { brandString } from '@deepseek-ai/dsh-brand'
import { createAssistantMessage, createToolResultMessage } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, Message, RequestMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import { describe, expect, it } from 'vitest'
import { resolveAdapterOptions } from '../src/config.ts'
import { serialize } from '../src/serialize.ts'
import { adapter, chunks, options, server, sse, textEvents, user } from './helpers.ts'

/** Secondary model the session switched to; the kimi history is replayed against it. */
const FLASH = 'deepseek-flash'
/** Call id named by the rejected request in the session log. */
const CALL = 'call_af9f4305466844d8be92319f'
/** Shape of the `bash` invocation stored with that call. */
const ARGS = { command: "sed -n '200,260p' presets/engineering/agent.cordis.yml", description: 'Read delegation section' }
const CLOSING = '让我再看委派机制的关键段。'

type WireMessage = { role?: string; content?: { type?: string }[] }

const connection = resolveAdapterOptions({})
const wire = (messages: RequestMessage[]) => serialize(
  options({ model: FLASH, messages }), connection, messages, new Map(), () => undefined,
)
const call = (id = CALL): ContentBlock => ({
  type: 'tool-call', id: brandString<ToolCallId>(id), name: 'bash', arguments: JSON.stringify(ARGS),
})
const result = (id = CALL) => createToolResultMessage({
  callId: brandString<ToolCallId>(id), content: [{ type: 'text', text: '--- 输出 ---' }], isError: false,
})
/** pi-ai envelope copied from the session log; `llm-deepseek` cannot sign this foreign replay state. */
const foreign = (content: ContentBlock[]): Message => createAssistantMessage({
  content,
  source: {
    provider: 'goai', model: 'kimi-k3.1-pro',
    replayState: {
      response: {
        kind: 'pi-ai', version: 2, api: 'openai-completions', provider: 'goai',
        model: 'kimi-k3.1-pro', responseId: '7e242de6836d4cf0a114f50ec453a35c', stopReason: 'toolUse',
      },
      blocks: content.map(block => ({ type: block.type })),
    },
  },
})
const blockTypes = (message: WireMessage | undefined) => message?.content?.map(block => block.type)

describe('cross-provider assistant turns', () => {
  it('moves the tool_use of a foreign [tool-call, text] turn behind its text', () => {
    const message = foreign([call(), { type: 'text', text: CLOSING }])
    const request = wire([user(), message, result()])

    expect(blockTypes(request.messages[1])).toEqual(['text', 'tool_use'])
    expect(request.messages[1]?.content.at(-1)).toEqual({
      type: 'tool_use', id: CALL, name: 'bash', input: ARGS,
    })
    expect(request.messages[2]).toEqual({
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: CALL, content: [{ type: 'text', text: '--- 输出 ---' }], is_error: false }],
    })
    // Durable content keeps the order another adapter wrote; only the wire body is reordered.
    expect(message.content.map(block => block.type)).toEqual(['tool-call', 'text'])
  })

  it('keeps thinking first while normalizing a foreign [reasoning, tool-call, text] turn', () => {
    const message = foreign([{ type: 'reasoning', text: '先定位委派配置。' }, call(), { type: 'text', text: CLOSING }])
    const request = wire([user(), message, result()])

    expect(blockTypes(request.messages[1])).toEqual(['thinking', 'text', 'tool_use'])
    expect(request.messages[1]?.content).toEqual([
      { type: 'thinking', thinking: '先定位委派配置。' },
      { type: 'text', text: CLOSING },
      { type: 'tool_use', id: CALL, name: 'bash', input: ARGS },
    ])
    expect(message.content.map(block => block.type)).toEqual(['reasoning', 'tool-call', 'text'])
  })

  it('normalizes a tool_use that merging two assistant messages pushed behind the text', () => {
    const request = wire([user(), foreign([call()]), foreign([{ type: 'text', text: CLOSING }]), result()])

    expect(blockTypes(request.messages[1])).toEqual(['text', 'tool_use'])
    expect(request.messages.map(message => message.role)).toEqual(['user', 'assistant', 'user'])
  })

  it('survives a provider that rejects any block after tool_use', async () => {
    const violation = 'messages.11.1: `tool_use` ids were found without `tool_result` blocks immediately after: '
      + `${CALL}. Each \`tool_use\` block must have a corresponding \`tool_result\` block in the next message.`
    const http = await server((response, _count, body) => {
      const messages = (body as { messages?: WireMessage[] }).messages ?? []
      const rejected = messages.some(message => (message.content ?? []).some(
        (block, index, content) => block.type === 'tool_use' && index !== content.length - 1,
      ))
      if (!rejected) { response.end(sse(textEvents)); return }
      response.statusCode = 400
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: violation } }))
    })
    try {
      const history = [user(), foreign([call(), { type: 'text', text: CLOSING }]), result()]
      const output = await chunks(adapter({ baseURL: http.url }).stream(options({ model: FLASH, messages: history })))
      expect(output.at(-1)).toMatchObject({ type: 'finish' })
      expect(http.requests).toHaveLength(1)
      expect(blockTypes((http.requests[0]?.body as { messages?: WireMessage[] }).messages?.[1])).toEqual(['text', 'tool_use'])
    } finally {
      await http.close()
    }
  })

  it('keeps both text blocks in order when text surrounds the tool call', () => {
    const message = foreign([{ type: 'text', text: '我先说一句' }, call(), { type: 'text', text: CLOSING }])
    const request = wire([user(), message, result()])

    expect(blockTypes(request.messages[1])).toEqual(['text', 'text', 'tool_use'])
    expect(request.messages[1]?.content.map(block => block.type === 'text' ? block.text : block.type))
      .toEqual(['我先说一句', CLOSING, 'tool_use'])
    expect(request.messages[1]?.content.at(-1)).toEqual({ type: 'tool_use', id: CALL, name: 'bash', input: ARGS })
    expect(request.messages[2]).toEqual({
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: CALL, content: [{ type: 'text', text: '--- 输出 ---' }], is_error: false }],
    })
  })

  it('preserves parallel call order when text sits between two tool calls', () => {
    const message = foreign([call('a'), { type: 'text', text: '两句之间' }, call('b')])
    const request = wire([user(), message, result('a'), result('b')])

    expect(blockTypes(request.messages[1])).toEqual(['text', 'tool_use', 'tool_use'])
    expect(request.messages[1]?.content.filter(block => block.type === 'tool_use').map(block => block.id))
      .toEqual(['a', 'b'])
    expect(request.messages[2]?.content).toEqual([
      { type: 'tool_result', tool_use_id: 'a', content: [{ type: 'text', text: '--- 输出 ---' }], is_error: false },
      { type: 'tool_result', tool_use_id: 'b', content: [{ type: 'text', text: '--- 输出 ---' }], is_error: false },
    ])
    // Reordering must not weaken the pairing check: one result for two calls still fails.
    expect(() => wire([user(), message, result('a')])).toThrow(expect.objectContaining({
      code: 'INVALID_REQUEST', message: expect.stringContaining('immediate results') as string,
    }))
  })

  it('serializes the same history identically twice without touching durable content', () => {
    for (const history of [
      [user(), foreign([{ type: 'text', text: '我先说一句' }, call(), { type: 'text', text: CLOSING }]), result()],
      [user(), foreign([call('a'), { type: 'text', text: '两句之间' }, call('b')]), result('a'), result('b')],
    ] satisfies RequestMessage[][]) {
      const saved = JSON.stringify(history)
      const first = wire(history)
      expect(blockTypes(first.messages[1])?.at(-1)).toBe('tool_use')
      expect(JSON.stringify(wire(history))).toBe(JSON.stringify(first))
      expect(JSON.stringify(history)).toBe(saved)
    }
  })

  it('still rejects a foreign turn whose tool calls never receive results', () => {
    for (const history of [
      [user(), foreign([call()]), foreign([{ type: 'text', text: CLOSING }])],
      [user(), foreign([call()])],
    ] satisfies RequestMessage[][]) {
      expect(() => wire(history)).toThrow(expect.objectContaining({
        code: 'INVALID_REQUEST', message: expect.stringContaining('unresolved') as string,
      }))
    }
  })
})
