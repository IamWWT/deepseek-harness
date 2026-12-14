/**
 * Node half of the Session panel plugin. The browser half in `src/client/`
 * owns every contribution; this entry exists so the package appears as an
 * ordinary Loader row, and accepts the legacy panel configuration.
 * @module @deepseek-ai/dsh-client-ui-session-panel
 */
import Schema from '@deepseek-ai/schemastery'

/** Legacy Session panel configuration. */
export interface SessionPanelConfig {
  /** @deprecated All sessions start expanded. Accepted for existing profiles. */
  readonly defaultExpanded: boolean
}

/** Legacy schema, kept so existing profiles continue to load. */
export const Config = Schema.object({
  defaultExpanded: Schema.boolean().default(true).volatile(),
})

/** Loader-visible no-op body; the browser half carries the feature. */
export function apply(): void {}
