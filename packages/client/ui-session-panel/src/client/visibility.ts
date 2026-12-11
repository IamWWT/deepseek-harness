/**
 * Session panel visibility: each Session's own show/hide state, the transient
 * overlay, the dock probes, and the presentation.
 *
 * 下游（2026-12-11）把「一个全局偏好」改成「每个会话各记各的」：
 * `expanded` 是开局默认（配置项 `defaultExpanded`），`toggled` 只记**与默认相反**的会话。
 * 这样在某一个会话里点收起，只影响那一个会话；切到别的会话照旧默认展开，
 * 刷新回来也回到默认。旧的单一 `pinned` 一关就全局关，所以「收起后再切会话就没面板了」。
 */
import { createSnapshotStore, type ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SessionPanelDockable, SessionPanelPresentation, SessionPanelProbes, SessionPanelVisibility } from './slots.ts'

const NO_SESSIONS: SessionPanelDockable = new Map()
const NO_PROBES: SessionPanelProbes = new Map()
const NO_TOGGLED: ReadonlySet<SessionId> = new Set()

/**
 * Whether one Session shows its panel when nothing else opts it out.
 * @param visibility - shared visibility state.
 * @param sessionId - Session asked about.
 * @returns whether that Session's panel shows by default.
 */
export function shownIn(visibility: SessionPanelVisibility, sessionId: SessionId): boolean {
  return visibility.toggled.has(sessionId) ? !visibility.expanded : visibility.expanded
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
  // 显示与否只看「本会话的开关 + 浮层」，空间只决定**怎么显示**（停靠 / 浮层）。
  // 旧逻辑把「没有停靠空间」当成「不显示」：右栏一展开或窗口一变窄，
  // 那块面板就整块消失，看起来像「跟着上一个会话跑了」。
  if (!shownIn(visibility, sessionId) && visibility.overlay !== sessionId) return 'hidden'
  return fits ? 'docked' : 'overlay'
}

/**
 * Visibility shared by every Session's toggle and panel, and whether each
 * mounted panel and each Session has room to dock. The panel's stylesheet
 * decides the room: each mounted panel renders a dock probe that is 1px wide
 * while its Chat View's end gutter holds the docked panel and 0 otherwise,
 * and this state observes only that probe, so it hears the decision flip
 * and nothing while the window resizes on one side of it or the transcript
 * grows. Docking follows one preference for all Sessions; at most one
 * Session's overlay is open, and it closes once its Session has room to dock
 * or no Chat View shows that Session any longer.
 */
export class SessionPanelState {
  /** 开局默认：每个会话显示面板，除非读者在某会话里点过收起（配置项可改）。 */
  private readonly expanded: boolean
  /** 与默认相反的那些会话：只影响它们自己，不落盘，刷新即回到默认。 */
  private readonly toggled = createSnapshotStore<ReadonlySet<SessionId>>(NO_TOGGLED)
  private readonly overlay = createSnapshotStore<SessionId | null>(null)
  private readonly room = createSnapshotStore<SessionPanelDockable>(NO_SESSIONS)
  private readonly fits = createSnapshotStore<SessionPanelProbes>(NO_PROBES)
  /** The Session of every attached probe. */
  private readonly owners = new Map<string, SessionId>()
  /** Stops observing each attached probe. */
  private readonly detachers = new Set<() => void>()
  private current: SessionPanelVisibility = { expanded: true, toggled: NO_TOGGLED, overlay: null }
  /** Stops following the open overlay's gutter. */
  private unfollow: () => void = () => {}

  /**
   * Apply the configured default for showing every Session's panel.
   *
   * Nothing is persisted: a reload returns to this default, and a toggle only
   * records the Sessions that differ from it. That is what makes
   * 「显示会话面板」可配置成默认展开或默认收起，而不必每次手动点。
   * @param defaultExpanded - configured default; omitted shows every Session.
   */
  constructor(defaultExpanded = true) {
    this.expanded = defaultExpanded
  }

  /** Combined visibility; the snapshot keeps its identity until a member changes. */
  readonly visibility: ObservableSnapshot<SessionPanelVisibility> = {
    getSnapshot: () => {
      const toggled = this.toggled.getSnapshot()
      const overlay = this.overlay.getSnapshot()
      if (this.expanded !== this.current.expanded
        || toggled !== this.current.toggled || overlay !== this.current.overlay) {
        this.current = { expanded: this.expanded, toggled, overlay }
      }
      return this.current
    },
    subscribe: (listener) => {
      const offToggled = this.toggled.subscribe(listener)
      const offOverlay = this.overlay.subscribe(listener)
      return () => {
        offToggled()
        offOverlay()
      }
    },
  }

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
   * size; a probe at least 1px wide has room. Detaching stops the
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
    const dockable = this.room.getSnapshot().get(sessionId)
    if (dockable === undefined) return
    const visibility = this.visibility.getSnapshot()
    const shown = shownIn(visibility, sessionId) || visibility.overlay === sessionId
    this.flip(sessionId, !shown)
    this.setOverlay(null)
  }

  /** 记「这个会话与默认相反」；只动它自己的开关，不牵连其他会话。 */
  private flip(sessionId: SessionId, shown: boolean): void {
    const shouldToggle = shown !== this.expanded
    const toggled = this.toggled.getSnapshot()
    const present = toggled.has(sessionId)
    if (shouldToggle === present) return
    const next = new Set(toggled)
    if (shouldToggle) next.add(sessionId)
    else next.delete(sessionId)
    this.toggled.set(next)
  }

  /**
   * Close a Session's panel only while it shows as an overlay, as an outside
   * press or a section opening another surface asks. A docked panel stays:
   * it covers no transcript, so a row opened from it must not collapse it for
   * the next visit. No effect while the Session is already collapsed.
   * @param sessionId - Session whose panel closes.
   */
  dismiss(sessionId: SessionId): void {
    if (this.overlay.getSnapshot() === sessionId) {
      this.setOverlay(null)
      return
    }
    if (!shownIn(this.visibility.getSnapshot(), sessionId)) return
    // `true` means this Session has room to dock; `undefined` means no Chat View shows it.
    if (this.room.getSnapshot().get(sessionId) === true) return
    this.flip(sessionId, false)
  }

  /**
   * Close a Session's overlay only, leaving its show state alone.
   * @param sessionId - Session whose overlay closes; another Session's overlay stays open.
   */
  closeOverlay(sessionId: SessionId): void {
    if (this.overlay.getSnapshot() === sessionId) this.setOverlay(null)
  }

  /** Stop following the open overlay's Session and stop observing every attached probe. */
  dispose(): void {
    this.stopFollowing()
    for (const detach of [...this.detachers]) detach()
  }

  private stopFollowing(): void {
    this.unfollow()
    this.unfollow = () => {}
  }

  private setOverlay(sessionId: SessionId | null): void {
    this.stopFollowing()
    this.overlay.set(sessionId)
    if (sessionId === null) return
    const check = (): void => {
      if (this.room.getSnapshot().get(sessionId) !== false) this.closeOverlay(sessionId)
    }
    this.unfollow = this.room.subscribe(check)
  }

  private attach(sessionId: SessionId, probe: string, element: HTMLElement): () => void {
    this.report(sessionId, probe, false)
    const measure: ResizeObserverCallback = (entries) => {
      for (const entry of entries) this.report(sessionId, probe, entry.contentRect.width >= 1)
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
