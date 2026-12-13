import { requireOptionalNativeModule } from 'expo'

/**
 * Android home surfaces: the 4x2 Watchdogs widget, the "X-Ray copied" Quick Settings tile and launcher shortcuts.
 * The app is the only writer: the widget draws what `setWidgetState` stored, and nothing native calls the network.
 */
export interface HomeSurfacesModule {
  /** Stores the widget state (JSON) and redraws every placed widget. Returns how many widgets are placed. */
  setWidgetState(json: string): number
  /** Redraws placed widgets from the stored state. Returns how many are placed. */
  updateWidgets(): number
  widgetCount(): number
  canPinWidget(): boolean
  /** Opens the launcher's "Add widget" dialog. False when the launcher cannot. */
  requestPinAppWidget(): boolean
  /** Android 13+ only. */
  canAddTile(): boolean
  requestAddTileService(): Promise<'added' | 'already_added' | 'not_added' | 'unsupported' | `error:${string}`>
  /** Dynamic shortcuts from `[{ mint, symbol }]` (the two most recent are used). Returns how many were set. */
  setRecentTokens(json: string): number
  canPinShortcut(): boolean
  requestPinShortcut(mint: string, symbol: string): boolean
}

/** Null where the native module is missing (web, or a build made before it existed). */
export const HomeSurfaces = requireOptionalNativeModule<HomeSurfacesModule>('HomeSurfaces')
