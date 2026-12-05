/**
 * Unicode code-point counting for the derived index.
 *
 * @module @deepseek-ai/dsh-session-query-sqlite/codepoints
 */

/**
 * Count Unicode code points without materializing them.
 *
 * `Array.from(text).length` answers the same question by building one array
 * entry per code point; the derived index stores this length for every
 * document, so warm-up pays that allocation tens of thousands of times. The
 * two must agree exactly, including on text that is not well formed: a lone
 * high surrogate is its own code point in `Array.from`, so it must not swallow
 * the code unit that follows it here.
 * @param text - the sanitized document text.
 * @returns the number of Unicode code points in `text`.
 */
export function countCodePoints(text: string): number {
  let count = 0
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if (code >= 0xD800 && code <= 0xDBFF && index + 1 < text.length) {
      const next = text.charCodeAt(index + 1)
      if (next >= 0xDC00 && next <= 0xDFFF) index += 1
    }
    count += 1
  }
  return count
}
