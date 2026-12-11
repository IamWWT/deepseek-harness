import { describe, expect, it } from 'vitest'
import { PARENT_ALIAS, reportAlias, reportScopeViolation } from '../src/report-scope.ts'

describe('reportAlias', () => {
  it('maps the reserved parent alias to the creator name', () => {
    expect(reportAlias('eng-coordinator', PARENT_ALIAS)).toBe('eng-coordinator')
    expect(reportAlias('lead', '  parent  ')).toBe('lead')
  })

  it('passes any other name through after trimming', () => {
    expect(reportAlias('eng-coordinator', ' reviewer ')).toBe('reviewer')
    expect(reportAlias('eng-coordinator', 'eng/checker')).toBe('eng/checker')
  })

  it('returns undefined when the root asks for its parent', () => {
    // The root has no creator; the caller turns this into a refusal instead of
    // resolving the literal string "parent" to some unrelated Session id.
    expect(reportAlias(undefined, PARENT_ALIAS)).toBeUndefined()
  })
})

describe('reportScopeViolation', () => {
  it('admits anything under tree reach', () => {
    expect(reportScopeViolation({ scope: 'tree', targetId: 'session-x' })).toBeUndefined()
  })

  it('admits the direct creator under parent reach', () => {
    expect(reportScopeViolation({
      scope: 'parent', parentName: 'eng-coordinator', parentId: 'session-p', targetId: 'session-p',
    })).toBeUndefined()
  })

  it('refuses a grandparent or sibling under parent reach', () => {
    const refusal = reportScopeViolation({
      scope: 'parent', parentName: 'eng-coordinator', parentId: 'session-p', targetId: 'session-root',
    })
    expect(refusal).toContain('only its direct creator')
    expect(refusal).toContain('"eng-coordinator"')
    expect(refusal).toContain('"parent"')
  })

  it('refuses everything when the caller has no creator under parent reach', () => {
    // A root mounted with parent reach is a configuration mistake; failing
    // closed keeps it from masquerading as a normal reporting member.
    expect(reportScopeViolation({ scope: 'parent', targetId: 'session-child' }))
      .toContain('only its direct creator')
  })
})
