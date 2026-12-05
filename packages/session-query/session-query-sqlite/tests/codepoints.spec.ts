import { describe, expect, it } from 'vitest'
import { countCodePoints } from '../src/codepoints.ts'

/**
 * The derived index stores this count per document, so it must agree with
 * `Array.from(text).length` for well-formed and malformed text alike.
 */
describe('countCodePoints', () => {
  it.each<[string, string]>([
    ['empty', ''],
    ['ascii', 'plain ascii text'],
    ['two-character CJK', '你好'],
    ['astral pair (Deseret letter)', '\u{10437}'],
    ['two astral pairs', '\u{10437}\u{10437}'],
    ['lone high surrogate', '\uD800'],
    ['two lone high surrogates', '\uD800\uD800'],
    ['lone high surrogate then ascii', '\uD800A'],
    ['ascii then lone high surrogate', 'A\uD800'],
    ['lone low surrogate', '\uDC00'],
    ['high surrogate then lone low surrogate', '\uD800\uDC00'],
    ['mixed', 'A\uD800\uD800B\u{10437}\uDC00C'],
  ])('counts %s exactly as Array.from does', (_label, text) => {
    expect(countCodePoints(text)).toBe(Array.from(text).length)
  })

  it('counts an astral pair as one code point rather than two code units', () => {
    expect(countCodePoints('\u{10437}')).toBe(1)
    expect('\u{10437}'.length).toBe(2)
  })
})
