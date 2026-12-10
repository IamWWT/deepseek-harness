/** Public configuration and typed failures for the combined session-query service. */

import { HarnessError } from '@deepseek-ai/dsh-llm'

/** Default maximum `before`/`after` raw-event window. */
export const SESSION_QUERY_READ_WINDOW_MAX = 50

/** Default maximum number of concurrent persisted-log reads in one batch read. */
export const SESSION_QUERY_DEFAULT_PERSISTED_INSPECT_CONCURRENCY = 4

/** Default maximum number of cold prepared-Session observations retained for reuse. */
export const SESSION_QUERY_DEFAULT_PREPARED_SESSION_CACHE_SIZE = 5

/**
 * Default maximum estimated resident bytes of cold prepared-Session observations
 * retained for reuse. An entry-count bound does not bound memory: restoring one
 * stored log costs roughly fifteen times its artifact bytes (measured: a 73 MiB
 * session log restores to ~1.1 GiB of live objects), so five cached entries can
 * hold several gigabytes. The byte bound is what actually keeps a long-running
 * host inside its memory budget; oversized sessions are observed and released
 * without being cached.
 */
export const SESSION_QUERY_PREPARED_SESSION_CACHE_MAX_BYTES = 512 * 1024 * 1024

/**
 * Estimated artifact bytes per stored event, used to price entries whose backend
 * does not report `sizeBytes` (a stored event's JSONL slice averages ~4 KiB).
 */
export const SESSION_QUERY_PREPARED_ARTIFACT_BYTES_PER_EVENT = 4 * 1024

/**
 * Measured ratio between a restored log's live objects and its artifact bytes
 * (73 MiB `.jsonl.zstd` artifact → 1.15 GiB RSS, 414 MiB heap during restore).
 * Used only to price cache entries, never to decide correctness.
 */
export const SESSION_QUERY_PREPARED_RESTORE_COST_RATIO = 15

/** Backend-independent configuration inherited by every session-query implementation. */
export interface Config {
  /** Maximum accepted raw read context on either side. Defaults to 50. */
  readWindowMax?: number
  /** Maximum concurrent persisted-log reads in one batch read. Defaults to 4. */
  persistedReadConcurrency?: number
  /**
   * Maximum cold prepared-Session observations retained for reuse, keyed by
   * durable revision. Entries pinned by active observation leases do not count
   * against this bound until released. Defaults to 5.
   */
  preparedSessionCacheSize?: number
}

/** Stable machine-routable failure taxonomy for session reads, traces, and search. */
export type SessionQueryErrorCode =
  | 'SESSION_QUERY_ABORTED'
  | 'SESSION_QUERY_CORRUPT_SESSION'
  | 'SESSION_QUERY_EVENT_NOT_FOUND'
  | 'SESSION_QUERY_INDEX_FAILED'
  | 'SESSION_QUERY_INVALID_CONFIG'
  | 'SESSION_QUERY_INVALID_CURSOR'
  | 'SESSION_QUERY_INVALID_FILTER'
  | 'SESSION_QUERY_INVALID_LIMIT'
  | 'SESSION_QUERY_INVALID_QUERY'
  | 'SESSION_QUERY_INVALID_LINEAGE'
  | 'SESSION_QUERY_INVALID_SURFACE'
  | 'SESSION_QUERY_INVALID_WINDOW'
  | 'SESSION_QUERY_PERSISTENCE_FAILED'
  | 'SESSION_QUERY_SEARCH_DISABLED'
  | 'SESSION_QUERY_SESSION_NOT_FOUND'
  | 'SESSION_QUERY_STALE_CURSOR'
  | 'SESSION_QUERY_SOURCE_CONFLICT'

/** Typed session-query failure whose `code` is one closed taxonomy member. */
export class SessionQueryError extends HarnessError {
  declare readonly code: SessionQueryErrorCode

  // The base stores the value; this signature narrows its open string code.
  // oxlint-disable-next-line typescript/no-useless-constructor
  constructor(message: string, code: SessionQueryErrorCode, options?: ErrorOptions) {
    super(message, code, options)
  }
}
