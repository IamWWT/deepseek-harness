/**
 * Cold-index warm-up budget shared by the two full-text search tools.
 *
 * @module @deepseek-ai/dsh-tool-session-query/budget
 */

/**
 * Default wall-clock budget for warming a cold search index inside one tool
 * call.
 *
 * 宁可慢一次，不要系统性漏：a budget that is too small does not make the
 * answer faster, it splits one complete answer into several calls that each
 * return fewer hits and keep saying `partial`. Correctness of the hit set comes
 * first; the budget exists only to keep one call inside a few seconds, and the
 * answer states whether the warm-up completed so a caller can decide to search
 * again. At 1.5 s of warm-up plus the call's own work — about 0.78 s of bounded
 * hit-title reads and roughly 0.6 s of observation, paging, and authorization
 * on the reference corpus — steady-state calls measured p50 1.0-1.3 s and p95
 * 1.2-1.7 s per query (`session_search`, n=60 samples per query). That is the
 * typical range, not a hard bound: the only hard bound is the answer checkpoint
 * below plus one in-flight page. Every call answers in time: complete when the workspace warms
 * up within the budget, otherwise from the committed prefix with `partial`
 * reported in the rendered answer, and the next call resumes where this one
 * stopped. The declared tool deadline stays the outer guard.
 */
export const DEFAULT_SEARCH_INDEX_BUDGET_MS = 1_500

/**
 * Wall-clock soft deadline for one complete `session_search` answer.
 *
 * The warm-up budget bounds only index warm-up, so on its own it leaves the
 * remaining work — observation, the ranked query, and every extra page — under
 * no bound, and the only hard limit would be the tool's declared 30 s deadline,
 * which the model experiences as `TOOL_TIMEOUT`.
 *
 * What this constant is, exactly: the **checkpoint**, not the finish time, and
 * the guard bounds the **paging loop**, not one provider round trip. The
 * deadline is tested after warm-up and before every further page, so the
 * observed finish time is 8 s plus the remaining time of the page already in
 * flight — with an injected 2 s per page it measured 9.8 s.
 *
 * The residual exposure is therefore one in-flight page: measured p95 428 ms
 * and max 536 ms per page on the reference corpus (60 page calls from complete
 * answers; 2.2 GB of stored logs, loadavg ~11 on 32 CPUs; a cold first page
 * reached ~1.9 s). No configuration reached 30 s in measurement, but the code
 * does not promise an arbitrary single page's duration. On expiry the call
 * answers from what is already committed and reports `partial: true` so the
 * caller knows another search will find more.
 */
export const SEARCH_ANSWER_DEADLINE_MS = 8_000

/**
 * How many hit titles one `session_search` answer reads from session logs.
 *
 * A title read is a full log read (fold the title from the events), measured at
 * roughly 26 ms per hit on the reference corpus, so the cost of an answer grows
 * with its hit count and `maxSearchResults` alone can push a broad query past
 * an interactive latency bar. Thirty reads cost about 0.78 s, which fits beside
 * {@link DEFAULT_SEARCH_INDEX_BUDGET_MS} inside that bar. Hits beyond the limit
 * still appear, with a placeholder title naming their session id, and the
 * rendered answer states how many titles it read, so the bound is visible
 * instead of silent. Ranking puts the strongest hits first, so the titles a
 * caller is most likely to need are the ones read.
 */
export const SEARCH_TITLE_READ_LIMIT = 30

/**
 * Resolve the warm-up budget for one tool declaration.
 *
 * A deployment may raise `searchTimeoutMs` for a slower host; the budget then
 * stays the smaller of the default and half the declared deadline, so it can
 * never become the timeout it guards against.
 * @param searchTimeoutMs - the validated cooperative deadline the tool declares.
 * @returns the warm-up budget this deployment passes to the query service.
 */
export function resolveSearchIndexBudgetMs(searchTimeoutMs: number): number {
  return Math.min(DEFAULT_SEARCH_INDEX_BUDGET_MS, Math.floor(searchTimeoutMs / 2))
}
