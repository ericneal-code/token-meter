export type Totals = {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  requests: number
}

/** One API response: when it landed and how many tokens it processed. */
export type Sample = { t: number; tokens: number }

export type Limit = { kind: string; percentUsed: number; resetsAt?: string }

export type Measure = {
  contextTokens?: number
  contextWindow: number
  contextPercent?: number
  limits: Limit[]
  costUsd?: number
}

export type LastTurn = { tokens: number; output: number; seconds: number }

/**
 * What the bar tracks and how it is drawn, and where the gauge sits.
 * Saved across sessions.
 */
export type BarOptions = {
  source: 'five_hour' | 'seven_day' | 'context'
  thickness: 'thin' | 'medium' | 'thick'
  /** A built-in palette, or `custom` for `customColors`. */
  palette: 'traffic' | 'claude' | 'colorblind' | 'mono' | 'custom'
  /** Start, middle and end colours, `#rrggbb`, for the custom palette. */
  customColors: [string, string, string]
  /** Where the bar leaves its start colour, in percent (0 to 90). */
  blendStart: number
  /** The band above the prompt, or a side panel. */
  position: 'band' | 'pane'
  /** `used` fills as usage grows; `remaining` starts full and drains, like a fuel gauge. */
  fill: 'used' | 'remaining'
}

/** The main row's tile order and the tiles left out. Saved across sessions. */
export type Layout = { order: string[]; hidden: string[] }

/** Arrange mode: whether it is on, and the tile picked up to move. */
export type Arrange = { isOn: boolean; picked: string | null }

declare module 'claude-code' {
  interface PluginState {
    'token-meter': {
      totals: Totals
      samples: Sample[]
      measure: Measure | null
      lastTurn: LastTurn | null
      isExpanded: boolean
      isHidden: boolean
      isMinimized: boolean
      tick: number
      barOptions: BarOptions
      layout: Layout
      arrange: Arrange
    }
  }
}
