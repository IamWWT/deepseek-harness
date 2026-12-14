import { createSnapshotStore, type ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SessionPanelDockable, SessionPanelPresentation, SessionPanelProbes, SessionPanelVisibility } from './slots.ts'

const NO_SESSIONS: SessionPanelDockable = new Map()
const NO_PROBES: SessionPanelProbes = new Map()

/**
 * Whether a Session's reader has left its panel open.
 * @param visibility - shared visibility state.
 * @param sessionId - Session asked about.
 * @returns whether that Session's panel shows.
 */
export function shownIn(visibility: SessionPanelVisibility, sessionId: SessionId): boolean {
  return !visibility.has(sessionId)
}

/**
 * Decide how the panel shows for one Session.
 * @param fits - whether the gutter can hold the docked panel.
 * @param visibility - shared visibility state.
 * @param sessionId - Session whose panel is decided.
 * @returns the presentation, or `hidden` when the panel renders nothing.
 */
export function presentationOf(
  fits: boolean, visibility: SessionPanelVisibility, sessionId: SessionId,
): SessionPanelPresentation | 'hidden' {
  if (!shownIn(visibility, sessionId)) return 'hidden'
  return fits ? 'docked' : 'overlay'
}

/**
 * Visibility shared by every Session's toggle and panel, and whether each
 * mounted panel and each Session has room to dock. The panel's stylesheet
 * decides the room: each mounted panel renders a dock probe that is 1px wide
 * while its Chat View's end gutter holds the docked panel and 0 otherwise,
 * and this state observes only that probe, so it hears the decision flip
 * and nothing while the window resizes on one side of it or the transcript
 * grows. Only the Session's header toggle changes its visibility.
 */
export class SessionPanelState {
  private readonly room = createSnapshotStore<SessionPanelDockable>(NO_SESSIONS)
  private readonly fits = createSnapshotStore<SessionPanelProbes>(NO_PROBES)
  /** The Session of every attached probe. */
  private readonly owners = new Map<string, SessionId>()
  /** Stops observing each attached probe. */
  private readonly detachers = new Set<() => void>()

  /** Explicitly hidden Sessions on this page; a reload starts with none. */
  readonly visibility = createSnapshotStore<SessionPanelVisibility>(new Set())

  /**
   * Whether each Session with a mounted panel has room to dock it: true while
   * any of its probes does. The snapshot keeps its identity until a Session
   * gains or loses its entry or its room changes.
   */
  readonly dockable: ObservableSnapshot<SessionPanelDockable> = this.room

  /**
   * Whether each attached probe's gutter holds the docked panel. The snapshot
   * keeps its identity until a probe attaches, detaches, or flips.
   */
  readonly probes: ObservableSnapshot<SessionPanelProbes> = this.fits

  /**
   * Create the element-ref lifecycle of one mounted panel's dock probe.
   * Attaching the element enters the probe without room and observes its
   * binary width, allowing fractional zoom rounding. Detaching stops the
   * observation and withdraws the probe. Without `ResizeObserver` the probe
   * stays without room, so the panel shows only as an overlay.
   * @param sessionId - Session the panel's Chat View shows.
   * @param probe - identity of the panel within the page.
   * @returns the ref callback for the probe element.
   */
  createProbeRef(sessionId: SessionId, probe: string): (element: HTMLElement | null) => void {
    let detach: (() => void) | undefined
    return (element) => {
      detach?.()
      detach = element === null ? undefined : this.attach(sessionId, probe, element)
    }
  }

  /**
   * Show or hide the panel from a Session's toggle. It flips only this
   * Session's show state; the presentation follows the room, docked when it
   * has some and an overlay otherwise. No effect while no Chat View shows the
   * Session.
   * @param sessionId - Session whose header holds the toggle.
   */
  toggle(sessionId: SessionId): void {
    if (!this.room.getSnapshot().has(sessionId)) return
    const hidden = new Set(this.visibility.getSnapshot())
    if (!hidden.delete(sessionId)) hidden.add(sessionId)
    this.visibility.set(hidden)
  }

  /** Stop observing every attached probe. */
  dispose(): void {
    for (const detach of [...this.detachers]) detach()
  }

  private attach(sessionId: SessionId, probe: string, element: HTMLElement): () => void {
    this.report(sessionId, probe, false)
    const measure: ResizeObserverCallback = (entries) => {
      // The CSS probe encodes zero or one. At 90% browser zoom Chromium reports
      // a 1px probe as 0.984375px. Decode the signal at its midpoint.
      for (const entry of entries) this.report(sessionId, probe, entry.contentRect.width > 0.5)
    }
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure)
    observer?.observe(element)
    const detach = (): void => {
      // The ref callback and dispose may both detach; the first one withdraws the probe.
      if (!this.detachers.delete(detach)) return
      observer?.disconnect()
      this.report(sessionId, probe, null)
    }
    this.detachers.add(detach)
    return detach
  }

  /** Record one probe's room, or its withdrawal, publishing only what changed. */
  private report(sessionId: SessionId, probe: string, dockable: boolean | null): void {
    const fits = this.fits.getSnapshot()
    if (fits.get(probe) !== (dockable ?? undefined)) {
      const next = new Map(fits)
      if (dockable === null) {
        next.delete(probe)
        this.owners.delete(probe)
      } else {
        next.set(probe, dockable)
        this.owners.set(probe, sessionId)
      }
      this.fits.set(next)
    }
    let any: boolean | undefined
    for (const [id, owner] of this.owners) {
      if (owner === sessionId) any = any === true || this.fits.getSnapshot().get(id) === true
    }
    const room = this.room.getSnapshot()
    if (room.get(sessionId) === any) return
    const next = new Map(room)
    if (any === undefined) next.delete(sessionId)
    else next.set(sessionId, any)
    this.room.set(next)
  }
}
