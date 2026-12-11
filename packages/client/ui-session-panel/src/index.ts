/**
 * Node half of the Session panel plugin. The browser half in `src/client/`
 * owns every contribution; this entry exists so the package appears as an
 * ordinary Loader row, and declares the settings the browser receives through
 * its synced Config.
 * @module @deepseek-ai/dsh-client-ui-session-panel
 */
import Schema from '@deepseek-ai/schemastery'

/** Settings the browser receives through its synced Config. */
export interface SessionPanelConfig {
  /** Whether the Session panel starts expanded in every Session. */
  readonly defaultExpanded: boolean
}

/**
 * Settings of the Session panel.
 *
 * `defaultExpanded` 是每个会话开局时「显示会话面板」的默认值：`true`（默认）开局展开，
 * `false` 开局收起。它只覆盖开局默认值 —— 展开后仍可用标题栏按钮随时收起，
 * 也不去展开右侧栏（右栏开合保持原样）。改这里要重装/重载插件才生效。
 */
export const Config = Schema.object({
  defaultExpanded: Schema.boolean().default(true).volatile(),
})

/** Loader-visible no-op body; the browser half carries the feature. */
export function apply(): void {}
