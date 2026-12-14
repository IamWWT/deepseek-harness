// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { SessionPanelState, presentationOf } from '../src/client/visibility.ts'

const A = 'session-a' as SessionId
const B = 'session-b' as SessionId

/** What the stubbed ResizeObserver holds for each observed probe element. */
interface Observation {
  /** Deliver one size report for the element. */
  readonly report: (width: number) => void
  /** Whether the observer was disconnected. */
  disconnected: boolean
}

const observations = new Map<Element, Observation>()
let nextProbe = 0

beforeEach(() => {
  localStorage.clear()
  observations.clear()
  vi.stubGlobal('ResizeObserver', class {
    private readonly callback: ResizeObserverCallback
    private readonly targets: Observation[] = []
    constructor(callback: ResizeObserverCallback) { this.callback = callback }
    observe(element: Element): void {
      const observation: Observation = {
        report: (width) => { this.callback([{ target: element, contentRect: { width } } as ResizeObserverEntry], {} as ResizeObserver) },
        disconnected: false,
      }
      this.targets.push(observation)
      observations.set(element, observation)
    }

    unobserve(): void {}
    disconnect(): void { for (const observation of this.targets) observation.disconnected = true }
  })
})

afterEach(() => {
  localStorage.clear()
  vi.unstubAllGlobals()
})

/**
 * One mounted panel's dock probe: its id, a size report for its element, and
 * its detachment, as the panel's ref drives them.
 */
function probeOf(state: SessionPanelState, sessionId: SessionId, width = 0) {
  nextProbe += 1
  const id = `probe-${nextProbe}`
  const element = document.createElement('span')
  const ref = state.createProbeRef(sessionId, id)
  ref(element)
  const observation = observations.get(element)
  if (observation === undefined) throw new Error('the probe element is not observed')
  if (width > 0) observation.report(width)
  return { id, element, observation, resize: observation.report, detach: () => { ref(null) } }
}

/** A state whose Chat Views show `A` and `B` without room to dock. */
function newState() {
  const state = new SessionPanelState()
  return { state, a: probeOf(state, A), b: probeOf(state, B) }
}

describe('presentationOf', () => {
  const shown = new Set<SessionId>()
  const hidden = new Set([A])
  it.each([
    [true, shown, 'docked'],
    [false, shown, 'overlay'],
    [true, hidden, 'hidden'],
    [false, hidden, 'hidden'],
  ] as const)('with room %s and hidden Sessions %s, shows %s', (fits, visibility, expected) => {
    expect(presentationOf(fits, visibility, A)).toBe(expected)
  })
})

describe('SessionPanelState dock probes', () => {
  it('enters an attached probe without room and gives it room from 1px of width', () => {
    const state = new SessionPanelState()
    expect(state.probes.getSnapshot().size).toBe(0)
    const probe = probeOf(state, A)
    expect(state.probes.getSnapshot().get(probe.id)).toBe(false)
    expect(state.dockable.getSnapshot().get(A)).toBe(false)
    // Within a pixel below the gutter that docks the panel the probe is narrower than 1px.
    probe.resize(0.5)
    expect(state.probes.getSnapshot().get(probe.id)).toBe(false)
    probe.resize(1)
    expect(state.probes.getSnapshot().get(probe.id)).toBe(true)
    expect(state.dockable.getSnapshot().get(A)).toBe(true)
    probe.resize(0)
    expect(state.probes.getSnapshot().get(probe.id)).toBe(false)
    expect(state.dockable.getSnapshot().get(A)).toBe(false)
  })

  it('gives a Session room while any of its probes has it, and drops the Session once its last probe detaches', () => {
    const state = new SessionPanelState()
    const main = probeOf(state, A, 1)
    const embedded = probeOf(state, A)
    expect(state.probes.getSnapshot()).toEqual(new Map([[main.id, true], [embedded.id, false]]))
    expect(state.dockable.getSnapshot().get(A)).toBe(true)
    main.detach()
    expect(main.observation.disconnected).toBe(true)
    expect(state.probes.getSnapshot()).toEqual(new Map([[embedded.id, false]]))
    expect(state.dockable.getSnapshot().get(A)).toBe(false)
    embedded.resize(1)
    expect(state.dockable.getSnapshot().get(A)).toBe(true)
    embedded.detach()
    expect(state.dockable.getSnapshot().has(A)).toBe(false)
    expect(state.probes.getSnapshot().size).toBe(0)
    // A second detachment of the same element withdraws nothing more.
    const before = state.dockable.getSnapshot()
    embedded.detach()
    expect(state.dockable.getSnapshot()).toBe(before)
  })

  it('publishes only when a probe flips or a Session changes its room', () => {
    const state = new SessionPanelState()
    const main = probeOf(state, A, 1)
    const probes = state.probes.getSnapshot()
    const dockable = state.dockable.getSnapshot()
    let probeCalls = 0
    let sessionCalls = 0
    const offProbes = state.probes.subscribe(() => { probeCalls += 1 })
    const offSessions = state.dockable.subscribe(() => { sessionCalls += 1 })
    main.resize(1)
    expect(state.probes.getSnapshot()).toBe(probes)
    expect(state.dockable.getSnapshot()).toBe(dockable)
    // A second Chat View without room changes the probes, not the Session's room.
    const embedded = probeOf(state, A)
    expect([probeCalls, sessionCalls]).toEqual([1, 0])
    main.resize(0)
    expect([probeCalls, sessionCalls]).toEqual([2, 1])
    embedded.detach()
    expect([probeCalls, sessionCalls]).toEqual([3, 1])
    offProbes()
    offSessions()
  })

  it('keeps a probe without room where ResizeObserver is missing', () => {
    vi.stubGlobal('ResizeObserver', undefined)
    const state = new SessionPanelState()
    const ref = state.createProbeRef(A, 'unobserved')
    ref(document.createElement('span'))
    expect(state.probes.getSnapshot().get('unobserved')).toBe(false)
    expect(state.dockable.getSnapshot().get(A)).toBe(false)
    ref(null)
    expect(state.dockable.getSnapshot().has(A)).toBe(false)
  })

  it('stops observing every attached probe on dispose, after which a detachment withdraws nothing', () => {
    const { state, a, b } = newState()
    state.dispose()
    expect([a.observation.disconnected, b.observation.disconnected]).toEqual([true, true])
    expect(state.probes.getSnapshot().size).toBe(0)
    expect(state.dockable.getSnapshot().size).toBe(0)
    const before = state.probes.getSnapshot()
    a.detach()
    expect(state.probes.getSnapshot()).toBe(before)
  })
})

describe('SessionPanelState visibility', () => {
  it('shows every Session by default and only hides the Session whose toggle was pressed', () => {
    const { state, a } = newState()
    a.resize(1)
    const first = state.visibility.getSnapshot()
    expect(first).toEqual(new Set())
    expect(state.visibility.getSnapshot()).toBe(first)

    state.toggle(A)
    expect(state.visibility.getSnapshot()).toEqual(new Set([A]))
    expect(presentationOf(true, state.visibility.getSnapshot(), B)).toBe('docked')
    state.toggle(A)
    expect(state.visibility.getSnapshot()).toEqual(new Set())
  })

  it('keeps a Session hidden through resizing and switching away, until its toggle is pressed again', () => {
    const { state, a } = newState()
    state.toggle(A)
    expect(presentationOf(false, state.visibility.getSnapshot(), A)).toBe('hidden')
    a.resize(1)
    expect(presentationOf(true, state.visibility.getSnapshot(), A)).toBe('hidden')
    a.detach()
    probeOf(state, A)
    expect(presentationOf(false, state.visibility.getSnapshot(), A)).toBe('hidden')
    state.toggle(A)
    expect(presentationOf(false, state.visibility.getSnapshot(), A)).toBe('overlay')
  })

  it('shows every Session again in a fresh page state', () => {
    const { state } = newState()
    state.toggle(A)
    expect(new SessionPanelState().visibility.getSnapshot()).toEqual(new Set())
  })

  it('ignores the toggle of a Session that no Chat View shows', () => {
    const state = new SessionPanelState()
    const before = state.visibility.getSnapshot()
    state.toggle(A)
    expect(state.visibility.getSnapshot()).toBe(before)
  })

  it('notifies visibility subscribers only on a toggle, and stops after unsubscribe', () => {
    const { state, a } = newState()
    const callback = vi.fn()
    const off = state.visibility.subscribe(callback)
    a.resize(1)
    expect(callback).not.toHaveBeenCalled()
    state.toggle(A)
    state.toggle(A)
    expect(callback).toHaveBeenCalledTimes(2)
    off()
    state.toggle(A)
    expect(callback).toHaveBeenCalledTimes(2)
  })
})
