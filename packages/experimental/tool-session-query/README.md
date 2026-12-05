---
description: "Workspace-authorized model-facing session history tools for agent developers and maintainers choosing, configuring, or debugging prior-session search, tracing, and event reads."
kind: "package-reference"
---

# @deepseek-ai/dsh-tool-session-query

English | [中文](README.zh.md)

## Summary

Use the experimental `dsh-tool-session-query` tools to let a model search earlier sessions, inspect event matches, trace session or event relationships, and read exact event data. Its five read-only tools return cursor-free text and authorize cross-session access only when the target session's `cwd` exactly matches the caller's; callers without a `cwd` can inspect only themselves. Search excludes the caller session and asks the model to narrow its query when the deployment result cap is reached. The package is opt-in, and enabling it adds fixed guidance plus five tool schemas to every model request.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Mount this package when the agent should be able to search its own prior sessions and inspect their relationships and events. The common path is explicit: mount the plugin over `ctx.sessionQuery` (backed by `dsh-session-query-sqlite`), then let the model call the tools.

### When to choose it

Choose it when a deployment wants model-driven retrieval of prior work — for example a coding agent that searches what it did in earlier sessions before starting a task. Avoid it when only programmatic retrieval is needed: `ctx.sessionQuery` itself serves code callers without the model-facing schema, prompt, and authorization layer.

### Configuration

| Field | Default | Meaning |
|---|---|---|
| `maxSearchResults` | `100` | Maximum authorized hits returned by one search call |
| `searchTimeoutMs` | `30000` | Cooperative deadline attached to both full-text search tools |

The generated [configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-tool-session-query) is the exhaustive source for every accepted field and its JSDoc.

### Cold-index latency budget

Both full-text tools pass a warm-up budget to the query service: `min(1500 ms, searchTimeoutMs / 2)`, owned by the internal `src/budget.ts`. The declared `searchTimeoutMs` is the outer cooperative guard; the budget is what actually keeps a cold index from turning into a timeout.

A budgeted answer is a correct subset of the unbudgeted hit set and never a silently short one. When the provider cannot warm everything the request could match inside the budget, it answers from what it already committed and sets `partial` on the page; the rendered text says the index is still warming and that a match may be missing, including for a page with no hits at all, which is otherwise rendered as "No prior session matches found." Every answer ends with a trailer that states both facts even when the answer is complete — `partial: false | titles_read: 30 (truncated: true)` — because an absent marker cannot be told apart from a complete one. `partial: true` means searching again is worthwhile; repeating the identical search resumes from the committed progress instead of restarting.

Why 1.5 seconds rather than something closer to the 30 s deadline: an index budget above the caller's latency bar cannot bound anything, while a budget below what a workspace needs buys latency by splitting one complete answer into several calls that each miss more hits. Completeness wins: at 1.5 s of warm-up plus the call's own observation, paging, and bounded hit-title reads (about 0.78 s at the 30-title limit), steady-state calls measured p50 1.0–1.3 s and p95 1.2–1.7 s per query on the reference corpus (n=60 samples per query). That is the typical range, not a hard bound, and its trailer says whether the answer is complete.

The warm-up budget bounds only warm-up, so a whole call is inspected separately by `SEARCH_ANSWER_DEADLINE_MS` (= 8 s): the deadline is a **checkpoint**, tested after warm-up and before every further page, and what it bounds is the **paging loop**, not one provider round trip. The finish time is therefore 8 s plus the remaining time of the page already in flight — with an injected 2 s per page it measured 9.8 s. The residual exposure is one in-flight page: measured p95 428 ms and max 536 ms per page on the reference corpus (60 page calls from complete answers; 2.2 GB of stored logs, loadavg ~11 on 32 CPUs, cold first page ~1.9 s), so no configuration reached 30 s in measurement, though the code does not promise an arbitrary single page's duration. Paging stops at the checkpoint, the answer is rendered from what was already collected, and the trailer reports `partial: true` so the caller knows another search will find more. The warm-up budget is clamped into whatever is left of this checkpoint, so the two can never starve or overrun each other.

Within-session search (`session_event_search`) indexes its one target unconditionally and is never budgeted, because stopping early there would leave no generation to answer from. It therefore also carries no warm-up marker: it can never be partial, so there is no "should I search again" decision to report.

### Bounded hit titles

`session_search` renders one title per hit, and a title is a full log read: folding it needs the session's events. That cost grows with the hit count, and with the shipped `maxSearchResults` of 100 a broad query spent more than half its wall clock reading titles alone.

The answer therefore reads titles for the first `SEARCH_TITLE_READ_LIMIT` (= 30) hits in render order — ranking puts the strongest hits first, so the titles a caller most likely needs are the ones read — and renders `（未取标题，见 <sessionId>）` for every later hit, naming the session so the model can read that one title itself when it matters. Thirty reads cost roughly 0.78 s at the measured ~26 ms per hit, which fits beside the index budget inside an interactive latency bar.

The trailer states what happened: `partial: false | titles_read: 30 (truncated: true)`, or `… titles_read: 5 (truncated: false)` when the answer read every hit title. `truncated` is derived from the hit count, never asserted, so it cannot be true for an answer that truncated nothing.

`session_trace` shares the same limit for the same reason at a different scale: it reads one title per visible lineage node — the target, then its ancestor chain outward, then its authorized descendants in visit order — and a deep tree would otherwise read one log per node. The first `SEARCH_TITLE_READ_LIMIT` visible nodes get real titles, every later node renders the same `（未取标题，见 <sessionId>）` placeholder, and the answer ends with `titlesTruncated: true | titles_read: 30` (or `titlesTruncated: false` when the visible tree fits). `session_event_search` and `session_event_read` read exactly one title each and need no bound.

### Unreadable sources

One stored log that cannot be read is a defect of that source, not of the search: failing the whole request would hide every readable match behind one damaged log. Such a source is skipped, counted, and reported — a session-search answer then carries one extra sentence, `1 source could not be read and was skipped; results are otherwise complete.`, and the `skippedUnreadable` count on the page. The note is a separate sentence on purpose: the fixed trailer shape stays byte-identical for its parsers, and the count means something different from either of the trailer's two fields. When the warm-up is also partial, "results are otherwise complete" is dropped, because a partial answer has a second reason to be short. Skipping is not deleting: a source that was indexed before and became unreadable still contributes the hits of that earlier revision, so its latest content is not guaranteed to appear in the answer. A query whose scope holds only readable sources carries no `skippedUnreadable` at all, so the field never becomes a constant.

The boundary is one source, not the target: a within-session search whose own target cannot be read still fails explicitly rather than answering "no matches" about a log it never read.

### What the model can do

| Tool | What the model gets |
|---|---|
| `session_search` | Sessions matching a literal query, ranked, with title and best-match excerpt; always omits the caller session |
| `session_event_search` | Events matching a literal query inside one authorized session; for the current session it stops before the step that invoked it |
| `session_trace` | The authorized ancestor chain and descendant tree of one session; unauthorized boundaries appear as markers without hidden ids |
| `session_event_trace` | One event's positional replacements and cited source-event relationships |
| `session_event_read` | One full unabridged event as JSON, plus optional neighboring event summaries |

Workspace authority is conservative: cross-session access requires exact `cwd` equality between target and caller session, and a caller without `cwd` can inspect only itself. Requested parent ids are deduplicated and authority-checked before search; missing and cross-workspace guesses behave identically. Search results are cursor-free: a capped result asks the model to narrow its query, and never exposes provider cursors, offsets, page sizes, or a model-controlled limit. Timestamps at the tool boundary are timezone-qualified ISO 8601 and become inclusive epoch-millisecond filters.

### Failures and recovery

Every trusted query-service call crosses one error sanitizer: caller cancellation is preserved exactly, corpus and provider diagnostics go to the internal log, and unsafe or unprintable failures fall back to the fixed `SESSION_QUERY_TOOL_FAILED` code and message. Local argument-validation and authorization errors keep their precise tool-owned messages (`SESSION_QUERY_TOOL_UNAUTHORIZED` for a target outside the caller workspace). The package performs no byte or character truncation and does not import a spill backend; deployments that need bounded inline output mount `@deepseek-ai/dsh-spill-policy`, which can replace oversized rendered text while retaining the complete result.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

This section explains the design decisions behind the tools and points at the code that realizes them; the observable behavior is fully covered in [Use this package](#use-this-package).

### Design philosophy

The consumer is built on one separation and three commitments:

- **Narrow read-only tools.** Five tools with flat snake-case schemas, each teaching one follow-up step; no cursor, offset, page-size, or model-controlled limit ever reaches the model.
- **Authority derived from the caller, never the model.** Caller identity comes from `ToolExecution.exec.agent`; workspace is exact-string `cwd` equality, re-checked against the header observed with each result.
- **One model-boundary sanitizer.** Every trusted `ctx.sessionQuery` call goes through the service boundary, which preserves cancellation and contains diagnostic and classification failures.
- **No second truncation format.** Results stay complete; the generic spill policy owns bounded inline output.

The design history lives in the [model-facing session query tools note](../../../.agents/notes/archived/feature/2026-07-24-model-facing-session-query-tools.md) and the [session-search-not-shipped-default note](../../../.agents/notes/archived/feature/2026-08-02-session-search-not-shipped-default.md).

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Plugin entry: config, prompt section, five tool registrations |
| [`src/input.ts`](src/input.ts) | Model schemas, argument normalization, filter construction |
| [`src/workspace-access.ts`](src/workspace-access.ts) | Caller identity, workspace authorization, title access, lineage projection |
| [`src/service-boundary.ts`](src/service-boundary.ts) | Trusted calls and model-safe error translation |
| [`src/operations.ts`](src/operations.ts) | The five operation workflows |
| [`src/presentation.ts`](src/presentation.ts) | Text result rendering and tool-call cards |

### Operation flow

Each executor derives the caller, normalizes the model's arguments into service filters, authorizes the target (or the requested parent ids) against the caller workspace, and collects results through the service boundary. Both search tools page internally through provider cursors while the observed generation stays valid, stopping at `maxSearchResults`; because one search consumes generation-bound provider cursors, the two search tools execute exclusively with sibling tool calls, while the three exact trace/read tools opt into parallel execution. Lineage output replaces unauthorized ancestor and descendant boundaries with markers containing no hidden session id.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

Read these pages when the package-level contract is not enough. They move from the tool surface to the underlying service, the schema catalog, and the design evidence.

- [Generated tool catalog](../../../docs/tool-catalog.md#deepseek-aidsh-tool-session-query) — the five tool schemas as the model sees them.
- [dsh-session-query](../../session-query/session-query/README.md) — the service these tools call.
- [dsh-session-query-sqlite](../../session-query/session-query-sqlite/README.md) — the full-text backend behind the two search tools.
- [Session Query subsystem reference](../../../docs/subsystems/session-query.md) — the type-level contract under the tools.
- [Model-facing session query tools](../../../.agents/notes/archived/feature/2026-07-24-model-facing-session-query-tools.md) — workspace authority, cursor-free results, and spill decisions.

-----

<a id="model-experience"></a>
## Model Experience

### System prompt

#### What the model sees

The model receives one fixed prior-history guidance section.

##### Prior-history guidance

```markdown
Use session_search to find relevant work from prior sessions, or session_event_search to search earlier events in one session. Search results are cursor-free and workspace-scoped. Follow a useful hit with session_trace, session_event_trace, or session_event_read when you need lineage, relationships, or exact data.
```

#### Token effect

One fixed concise section is present on each request while the plugin is mounted.

#### KV Cache effect

Prefix-stable while the plugin and guidance text are unchanged.

### Tool schemas

#### What the model sees

The model sees the generated [`session_search`, `session_event_search`, `session_trace`, `session_event_trace`, and `session_event_read` schemas](../../../docs/tool-catalog.md#deepseek-aidsh-tool-session-query). Search filters add fixed schema tokens, while cursors, workspace paths, output pagination, and model-controlled result limits remain absent.

#### Token effect

Five fixed read-only schemas are sent on each request while visible.

#### KV Cache effect

Prefix-stable while tool visibility and definitions are unchanged.

### Tool results

#### What the model sees

Each successful call emits one plain-text block. Search results include titles and best-match excerpts; traces include all authorized relationships; event reads include unabridged target JSON. The generic spill policy may replace oversized inline text with its preview, opaque locator, and retrieval hint. Appending to this output is a breaking change for every consumer that matches on the whole text: before adding a trailer, prefix, or section to a rendered result, grep for consumers that compare the complete text or anchor a snippet at the block end. The one known case is the client details model (`packages/client/ui-tool/src/client/tool/models/inspection-details-model.ts`), which lost its zero-match card when the answer trailer was introduced because it tested `text === 'No prior session matches found.'`; extend such parsers in the same change, and prefer matching a fixed sentence as a substring of the body with the trailer stripped.

#### Token effect

Results are data-dependent and remain in logged tool history until compaction; `maxSearchResults` bounds search-hit count.

#### KV Cache effect

Append-only result text follows the reusable request prefix and does not invalidate earlier cache entries.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>


These limits define when this package is a poor fit or needs special operational care. They are current package constraints, not a task backlog.

- **Search caps without continuation** — search returns at most the deployment cap and asks the model to narrow its query when more matches exist; there is no continuation token.
- **Conservative workspace identity** — workspace identity is exact-string `cwd` equality, so symlink-equivalent paths do not share authority.
- **Inline payloads without the spill policy** — custom compositions without the generic spill policy accept complete trace and event payloads inline.
- **First cold search of a large workspace is partial** — a cold derived index over a big workspace cannot warm inside the latency budget in one call. The first answer says `partial: true` in its trailer and converges over repeated calls; only a persisted index path removes the warm-up entirely, and this package does not choose one for the deployment.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

This Dev Note is working context for maintainers: open design questions and directions that are not decided. It is explicitly non-authoritative — shipped behavior, limits, and accepted rationale live in the sections above, the package code, and the linked Agent Notes.

#### Future: broader workspace semantics

Exact-string `cwd` equality is deliberately conservative; symlink-aware or canonical-path workspace identity would change which sessions share authority and is undecided.

</details>
