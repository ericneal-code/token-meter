import { atom, read, update } from 'claude-code'
import type { Register, SessionContextUsage, SessionCost, SessionRateLimit } from 'claude-code'

import type { Arrange, BarOptions, LastTurn, Layout, Measure, Sample, Totals } from '../types'

const ZERO: Totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, requests: 0 }

const totals = atom({ plugin: 'token-meter', key: 'totals' } as const, ZERO)
const samples = atom({ plugin: 'token-meter', key: 'samples' } as const, [] as Sample[])
const measure = atom({ plugin: 'token-meter', key: 'measure' } as const, null as Measure | null)
const lastTurn = atom({ plugin: 'token-meter', key: 'lastTurn' } as const, null as LastTurn | null)
const isExpanded = atom({ plugin: 'token-meter', key: 'isExpanded' } as const, false)
const isHidden = atom({ plugin: 'token-meter', key: 'isHidden' } as const, false)
const isMinimized = atom({ plugin: 'token-meter', key: 'isMinimized' } as const, false)
/** Bumped once a minute so the reset countdowns redraw while idle. */
const tick = atom({ plugin: 'token-meter', key: 'tick' } as const, 0)

/** Built-in bar palettes, [start, middle, end], as in the browser add-on. */
const PALETTES: Record<Exclude<BarOptions['palette'], 'custom'>, { name: string; colors: [string, string, string] }> = {
  traffic: { name: 'Traffic light', colors: ['#3FA46A', '#D97757', '#D64545'] },
  claude: { name: 'Claude', colors: ['#C96442', '#C96442', '#B5432E'] },
  colorblind: { name: 'Color-blind safe', colors: ['#3B7DD8', '#E69F00', '#C25B00'] },
  mono: { name: 'Monochrome', colors: ['#8A8A85', '#5F5E5A', '#2C2C2A'] },
}

const DEFAULT_BAR: BarOptions = {
  source: 'five_hour',
  thickness: 'medium',
  palette: 'traffic',
  customColors: ['#3FA46A', '#D97757', '#D64545'],
  blendStart: 50,
  position: 'band',
  fill: 'used',
}
const barOptions = atom({ plugin: 'token-meter', key: 'barOptions' } as const, DEFAULT_BAR)
/** The `$.store` key the bar options are saved under, so they outlive a session. */
const BAR_STORE_KEY = 'barOptions'

/** The side panel the gauge can be shown in instead of the band. */
const PANE_ID = 'usage-gauge'
const PANE_TITLE = 'Usage gauge'

/** Bar heights in pixels: [under the full meter, minimized]. */
const THICKNESS: Record<BarOptions['thickness'], readonly [number, number]> = {
  thin: [6, 4],
  medium: [10, 6],
  thick: [14, 8],
}

const SOURCE_LABEL: Record<BarOptions['source'], string> = {
  five_hour: '5-hour limit',
  seven_day: 'Weekly limit',
  context: 'Chat capacity',
}

const DEFAULT_LAYOUT: Layout = { order: [], hidden: [] }
const layout = atom({ plugin: 'token-meter', key: 'layout' } as const, DEFAULT_LAYOUT)
const arrange = atom({ plugin: 'token-meter', key: 'arrange' } as const, { isOn: false, picked: null } as Arrange)
/** The `$.store` key the tile layout is saved under. */
const LAYOUT_STORE_KEY = 'layout'

/** Reads a saved layout, keeping only lists of strings. */
const parseLayout = (raw: unknown): Layout => {
  const o = (raw ?? {}) as Partial<Record<keyof Layout, unknown>>
  const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])
  return { order: strings(o.order), hidden: strings(o.hidden) }
}

/**
 * The tiles in the person's order: saved keys first, as far as this account
 * has them, then any tile the saved order never named, in the default order.
 */
const ordered = <T extends { key: string }>(tiles: T[], order: string[]): T[] => {
  const byKey = new Map(tiles.map(t => [t.key, t]))
  const first = order.flatMap(k => (byKey.has(k) ? [byKey.get(k)!] : []))
  return [...first, ...tiles.filter(t => !order.includes(t.key))]
}

/** Moves `key` so it lands before the tile now at `slot` (or last, past the end). */
const moveTo = (keys: string[], key: string, slot: number): string[] => {
  const from = keys.indexOf(key)
  if (from < 0) return keys
  const rest = keys.filter(k => k !== key)
  const at = from < slot ? slot - 1 : slot
  return [...rest.slice(0, at), key, ...rest.slice(at)]
}

const isHex = (c: unknown): c is string => typeof c === 'string' && /^#[0-9a-f]{6}$/i.test(c)

/** Reads saved options, keeping only values this version knows. */
const parseBarOptions = (raw: unknown): BarOptions => {
  const o = (raw ?? {}) as Partial<Record<keyof BarOptions, unknown>>
  const palette = o.palette === 'custom' || (typeof o.palette === 'string' && o.palette in PALETTES) ? o.palette : DEFAULT_BAR.palette
  const custom = Array.isArray(o.customColors) && o.customColors.length === 3 && o.customColors.every(isHex)
  const blend = Number(o.blendStart)
  return {
    source: o.source === 'seven_day' || o.source === 'context' || o.source === 'five_hour' ? o.source : DEFAULT_BAR.source,
    thickness: o.thickness === 'thin' || o.thickness === 'thick' || o.thickness === 'medium' ? o.thickness : DEFAULT_BAR.thickness,
    palette: palette as BarOptions['palette'],
    customColors: custom ? (o.customColors as [string, string, string]) : [...DEFAULT_BAR.customColors],
    blendStart: Number.isFinite(blend) ? Math.min(90, Math.max(0, Math.round(blend))) : DEFAULT_BAR.blendStart,
    position: o.position === 'pane' ? 'pane' : 'band',
    fill: o.fill === 'remaining' ? 'remaining' : 'used',
  }
}

/** Rolling window the usage rate is averaged over. */
const RATE_WINDOW_MS = 5 * 60 * 1000
const MAX_SAMPLES = 500

const fmt = (n: number): string => {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 10_000 ? 0 : 1)}k`
  return String(Math.round(n))
}

const limitName = (kind: string): string =>
  kind === 'five_hour' ? '5-hour limit' : kind === 'seven_day' ? 'Weekly limit' : kind === 'spend_limit' ? 'Spend limit' : kind

const resetIn = (iso: string | undefined, now: number): string => {
  if (!iso) return ''
  const ms = Date.parse(iso) - now
  if (!(ms > 0)) return ''
  const hours = Math.floor(ms / 3_600_000)
  const mins = Math.round((ms % 3_600_000) / 60_000)
  return hours >= 24
    ? `resets in ${Math.round(hours / 24)}d`
    : hours > 0
      ? `resets in ${hours}h ${mins}m`
      : `resets in ${mins}m`
}

// ---- color -----------------------------------------------------------------

/** The unused part of the bar: a gray that reads on light and dark grounds. */
const SVG_TRACK = 'rgba(128,128,128,0.22)'
/** The rule between cells, and its height in pixels: about a label plus a value. */
const SVG_RULE = 'rgba(128,128,128,0.45)'
const DIVIDER_HEIGHT = 30
const DIVIDER_WIDTH = 9

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n))
const hexToRgb = (hex: string) => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16))
const rgbToHex = (rgb: number[]) => `#${rgb.map(v => clamp(Math.round(v), 0, 255).toString(16).padStart(2, '0')).join('')}`

const rgbToHsl = (rgb: number[]): [number | null, number, number] => {
  const [r, g, b] = rgb.map(v => v / 255) as [number, number, number]
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  const l = (max + min) / 2
  if (max === min) return [null, 0, l] // gray: no hue
  const d = max - min
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min)
  const h = max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4
  return [h * 60, s, l]
}

const hslToRgb = (h: number, s: number, l: number) => {
  const k = (n: number) => (n + h / 30) % 12
  const a = s * Math.min(l, 1 - l)
  const f = (n: number) => l - a * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1))
  return [f(0), f(8), f(4)].map(v => v * 255)
}

/**
 * Blends two colors, `t` from 0 (all `a`) to 1 (all `b`), around the color
 * wheel the short way, so green to orange passes through yellow rather than
 * a muddy olive. A gray end takes the other end's hue.
 */
const mix = (a: string, b: string, t: number): string => {
  const u = clamp(t, 0, 1)
  const [h1, s1, l1] = rgbToHsl(hexToRgb(a))
  const [h2, s2, l2] = rgbToHsl(hexToRgb(b))
  const from = h1 ?? h2 ?? 0
  const to = h2 ?? h1 ?? 0
  const turn = ((to - from + 540) % 360) - 180
  return rgbToHex(hslToRgb((from + turn * u + 360) % 360, s1 + (s2 - s1) * u, l1 + (l2 - l1) * u))
}

const paletteColors = (o: BarOptions): [string, string, string] =>
  o.palette === 'custom' ? o.customColors : PALETTES[o.palette].colors

/**
 * The bar's one color for a percentage: the start color up to `blendStart`,
 * blending to the middle color halfway to 100%, then to the end color.
 */
const blendColor = (pct: number, o: BarOptions): string => {
  const [start, middle, end] = paletteColors(o)
  const from = o.blendStart
  if (pct <= from) return start
  const half = from + (100 - from) / 2
  if (pct <= half) return mix(start, middle, (pct - from) / (half - from || 1))
  return mix(middle, end, (pct - half) / (100 - half || 1))
}

/** A number's color: plain until 70%, then the palette's middle, its end from 90%. */
const alertColor = (pct: number | undefined, o: BarOptions) => {
  if (pct === undefined || pct < 70) return undefined
  const [, middle, end] = paletteColors(o)
  return pct >= 90 ? end : middle
}


const toMeasure = (context: SessionContextUsage, limits: SessionRateLimit[], cost?: SessionCost): Measure => ({
  contextTokens: context.tokens,
  contextWindow: context.window,
  contextPercent: context.percent,
  limits: limits.map(l => ({ kind: l.kind, percentUsed: l.percentUsed, resetsAt: l.resetsAt })),
  costUsd: cost?.usd,
})

/** A cell of the strip: its label, its number and the unit beside it. */
type Cell = { key: string; label: string; value: string; unit?: string; color?: string }

/** Saves bar options for this session and later ones. */
async function saveBar($: any, fn: (o: BarOptions) => BarOptions) {
  const next = await update($, barOptions, o => fn(parseBarOptions(o)))
  await $.store.set(BAR_STORE_KEY, next)
  return next
}

/** Moves the gauge between the band above the prompt and a side panel. */
async function setPosition($: any, position: BarOptions['position']) {
  await saveBar($, o => ({ ...o, position }))
  if (position === 'pane') await $.ui.open({ id: PANE_ID, title: PANE_TITLE })
  else await $.ui.close({ id: PANE_ID })
}

/**
 * Draws the gauge for the band above the prompt (`band`: tiles in one row) or
 * the side panel (`pane`: tiles stacked). Both share every reading, control
 * and option.
 */
async function drawGauge($: any, e: any, mode: 'band' | 'pane') {
  const { Box, Button, Text, Svg } = $.ui.resolve(e)
  const m: Measure | null = await read($, measure)
  await read($, tick)
  const now: number = await $.clock.now()
  const pct = m?.contextPercent
  // Parsed on every draw: a value saved by an earlier version may lack newer fields.
  const opts: BarOptions = parseBarOptions(await read($, barOptions))

  // What the bar tracks is the person's choice; a limit this account does
  // not report (an API-key account has none) falls back to chat capacity.
  const chosen = opts.source === 'context' ? undefined : m?.limits.find(l => l.kind === opts.source)
  const barPct = chosen ? chosen.percentUsed : pct
  const barLabel = chosen ? SOURCE_LABEL[opts.source] : SOURCE_LABEL.context
  const fallback = opts.source !== 'context' && !chosen ? ` (${SOURCE_LABEL[opts.source]} not available)` : ''
  /** "64% used", or with the fuel-gauge fill "36% left (64% used)". */
  const amount = (usedPct: number) =>
    opts.fill === 'remaining'
      ? `${Math.max(0, 100 - Math.round(usedPct))}% left (${Math.round(usedPct)}% used)`
      : `${Math.round(usedPct)}% used`
  const barDetail = chosen
    ? `${barLabel}: ${amount(chosen.percentUsed)}${resetIn(chosen.resetsAt, now) ? ` · ${resetIn(chosen.resetsAt, now)}` : ''}`
    : pct === undefined
      ? `${barLabel}: not measured yet${fallback}`
      : `${barLabel}: ${amount(pct)}${m && m.contextTokens !== undefined ? ` · ${fmt(m.contextTokens)} of ${fmt(m.contextWindow)} tokens` : ''}${fallback}`

  const usedShare = clamp(barPct ?? 0, 0, 100)
  /** How much of the bar is filled: what is used, or with the fuel-gauge fill what is left. */
  const fillShare = opts.fill === 'remaining' ? 100 - usedShare : usedShare
  /** Its one color, blended by how much is used whichever way it fills. */
  const fillColor = blendColor(usedShare, opts)

  /**
   * The bar's tooltip: a small card naming what the bar measures, revealed
   * while the pointer is over the bar's keyed Box (`side` puts it beside a
   * vertical bar, toward the conversation, instead of above).
   */
  const tooltip = (side: boolean) => (
    <Box
      position="absolute"
      {...(side ? { top: 0, right: 2 } : { top: -2, left: 0 })}
      display="none"
      hover={{ display: 'flex' }}
      backgroundColor="text"
      paddingX="sm"
    >
      <Text size="caption" color="inverseText" wrap="truncate-end">{barDetail}</Text>
    </Box>
  )

  /**
   * One continuous bar across the width in one solid color, the rest faint.
   * On graphical surfaces it is a drawn image stretched to the full width;
   * hovering it shows what it measures.
   */
  const capacityLine = (size: 'body' | 'heading') => {
    const share = fillShare
    const color = fillColor

    if (e.surface !== 'terminal') {
      // Not `h`: that name is the JSX factory, and shadowing it breaks every element below.
      const [full, mini] = THICKNESS[opts.thickness]
      const thickness = size === 'heading' ? full : mini
      const r = thickness / 2
      const used = share > 0 ? `<rect width="${share * 10}" height="${thickness}" rx="${r}" fill="${color}"/>` : ''
      const source =
        `<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="${thickness}" viewBox="0 0 1000 ${thickness}" preserveAspectRatio="none">` +
        `<rect width="1000" height="${thickness}" rx="${r}" fill="${SVG_TRACK}"/>${used}</svg>`
      return (
        <Box key={`line-${size}`} flexGrow={1} position="relative">
          <Box flexGrow={1} overflow="hidden">
            <Svg source={source} height={thickness} alt={barDetail} />
          </Box>
          {tooltip(false)}
        </Box>
      )
    }

    const glyphs = '━'.repeat(600)
    return (
      <Box key={`line-${size}`} flexGrow={1} overflow="hidden">
        {share > 0 ? (
          <Box width={`${share}%`} overflow="hidden">
            <Text size={size} color={color} wrap="clip">{glyphs}</Text>
          </Box>
        ) : null}
        {share < 100 ? (
          <Box flexGrow={1} overflow="hidden">
            <Text size={size} color="subtle" wrap="clip">{glyphs}</Text>
          </Box>
        ) : null}
      </Box>
    )
  }

  if (await read($, isMinimized)) {
    return (
      <Box gap="xs" alignItems="center" paddingX="sm">
        {capacityLine('body')}
        <Button key="restore" plain dimColor label="+" onPress={() => update($, isMinimized, () => false)} />
      </Box>
    )
  }

  const tot: Totals = await read($, totals)
  const smp: Sample[] = await read($, samples)
  const last: LastTurn | null = await read($, lastTurn)
  const expanded: boolean = await read($, isExpanded)

  const used = tot.input + tot.output + tot.cacheRead + tot.cacheWrite
  const inputSide = tot.input + tot.cacheRead + tot.cacheWrite
  const hit = inputSide > 0 ? Math.round((tot.cacheRead / inputSide) * 100) : undefined

  const recent = smp.filter(x => now - x.t < RATE_WINDOW_MS)
  const span = recent.length > 1 ? Math.max(60_000, now - (recent[0]?.t ?? now)) : 60_000
  const perMin = recent.reduce((n, x) => n + x.tokens, 0) / (span / 60_000)

  /** A thin vertical rule between two cells, as tall as a cell. */
  const divider = (key: string) =>
    e.surface === 'terminal' ? (
      <Box key={key} flexDirection="column">
        <Text size="caption" dimColor>│</Text>
        <Text size="footnote" dimColor>│</Text>
      </Box>
    ) : (
      // One drawn rule (two text glyphs of different sizes never line up),
      // centered in an image wide enough that the surface keeps it.
      <Box key={key} flexShrink={0}>
        <Svg
          source={
            `<svg xmlns="http://www.w3.org/2000/svg" width="${DIVIDER_WIDTH}" height="${DIVIDER_HEIGHT}" viewBox="0 0 ${DIVIDER_WIDTH} ${DIVIDER_HEIGHT}">` +
            `<rect x="${(DIVIDER_WIDTH - 1) / 2}" width="1" height="${DIVIDER_HEIGHT}" fill="${SVG_RULE}"/></svg>`
          }
          width={DIVIDER_WIDTH}
          height={DIVIDER_HEIGHT}
          alt="Divider"
        />
      </Box>
    )

  /** One cell: the label small and quiet on top, the number below with its unit. */
  const cell = (c: Cell) => (
    <Box key={c.key} flexDirection="column" flexGrow={1} flexShrink={1} paddingX="sm" paddingY={mode === 'pane' ? 'xs' : 0}>
      <Text size="caption" dimColor wrap="truncate-end">{c.label}</Text>
      <Box gap="xs">
        <Text size="footnote" weight="semibold" tabular color={c.color}>{c.value}</Text>
        {c.unit ? <Text size="caption" dimColor wrap="truncate-end">{c.unit}</Text> : null}
      </Box>
    </Box>
  )

  /** A row of cells with rules between them. */
  const strip = (key: string, cells: Cell[], tail?: unknown) => (
    <Box key={key} paddingY="xs" alignItems="center">
      {cells.flatMap((c, i) => (i === 0 ? [cell(c)] : [divider(`${key}-d${i}`), cell(c)]))}
      {tail}
    </Box>
  )

  const limits = m?.limits ?? []
  const mainCells: Cell[] = [
    {
      key: 'ctx',
      label: 'Chat capacity',
      value: pct === undefined ? '—' : `${pct}%`,
      unit: m && m.contextTokens !== undefined ? `${fmt(m.contextTokens)} / ${fmt(m.contextWindow)}` : undefined,
      color: alertColor(pct, opts),
    },
    { key: 'used', label: 'Session', value: fmt(used), unit: 'tokens' },
    { key: 'rate', label: 'Speed', value: fmt(perMin), unit: '/min' },
    ...(m?.costUsd !== undefined ? [{ key: 'cost', label: 'Cost', value: `$${m.costUsd.toFixed(2)}`, unit: 'est.' }] : []),
    ...limits.map(l => ({
      key: l.kind,
      label: limitName(l.kind),
      value: `${l.percentUsed}%`,
      unit: resetIn(l.resetsAt, now) || undefined,
      color: alertColor(l.percentUsed, opts),
    })),
  ]

  // The person's arrangement: their order, minus the tiles they hid.
  const lay: Layout = await read($, layout)
  const arr: Arrange = await read($, arrange)
  const allTiles = ordered(mainCells, lay.order)
  const shownTiles = allTiles.filter(c => !lay.hidden.includes(c.key))
  const tileKeys = allTiles.map(c => c.key)

  /** Changes the layout and saves it for later sessions. */
  const saveLayout = async (fn: (l: Layout) => Layout) => {
    const nextLayout = await update($, layout, fn)
    await $.store.set(LAYOUT_STORE_KEY, nextLayout)
  }

  /** A drop point before tile `i` (or after the last), shown while a tile is picked up. */
  const slot = (i: number) =>
    arr.picked === null ? null : (
      <Button
        key={`slot-${i}`}
        plain
        label="↓"
        onPress={async () => {
          const picked = arr.picked
          if (picked === null) return
          await saveLayout(l => ({ ...l, order: moveTo(tileKeys, picked, i) }))
          await update($, arrange, a => ({ ...a, picked: null }))
        }}
      />
    )

  /** One tile in Arrange mode: press to pick it up (or put it down), and its Hide or Show. */
  const arrangeTile = (c: Cell) => {
    const isHiddenTile = lay.hidden.includes(c.key)
    const isPicked = arr.picked === c.key
    return (
      <Box key={`tile-${c.key}`} gap="xs" alignItems="center">
        <Button
          key={`pick-${c.key}`}
          plain
          dimColor={isHiddenTile && !isPicked}
          label={`${isPicked ? '◆ ' : ''}${c.label}${isHiddenTile ? ' (hidden)' : ''}`}
          onPress={() => update($, arrange, a => ({ ...a, picked: a.picked === c.key ? null : c.key }))}
        />
        <Button
          key={`eye-${c.key}`}
          plain
          dimColor
          label={isHiddenTile ? 'Show' : 'Hide'}
          onPress={() =>
            saveLayout(l => ({
              ...l,
              hidden: isHiddenTile ? l.hidden.filter(k => k !== c.key) : [...l.hidden, c.key],
            }))
          }
        />
      </Box>
    )
  }

  const arrangePanel = (
    <Box key="arrange" flexDirection="column" gap="xs" paddingX="sm" paddingY="xs">
      <Box key="arrange-head" gap="md" alignItems="center" flexWrap="wrap">
        <Text size="caption" dimColor>
          {arr.picked === null
            ? 'Click a tile to pick it up. Hide removes it from the row.'
            : 'Now click ↓ where it should go, or the tile again to put it back.'}
        </Text>
        <Button
          key="arrange-reset"
          plain
          dimColor
          label="Reset"
          onPress={async () => {
            await saveLayout(() => DEFAULT_LAYOUT)
            await update($, arrange, a => ({ ...a, picked: null }))
          }}
        />
        <Button key="arrange-done" plain label="Done" onPress={() => update($, arrange, () => ({ isOn: false, picked: null }))} />
      </Box>
      <Box key="arrange-row" gap="sm" alignItems="center" flexWrap="wrap">
        {allTiles.flatMap((c, i) => [slot(i), arrangeTile(c)])}
        {slot(allTiles.length)}
      </Box>
    </Box>
  )

  const detailCells: Cell[] = [
    { key: 'in', label: 'Input', value: fmt(tot.input) },
    { key: 'out', label: 'Output', value: fmt(tot.output) },
    { key: 'cr', label: 'Cache read', value: fmt(tot.cacheRead), unit: hit !== undefined ? `${hit}% hit` : undefined },
    { key: 'cw', label: 'Cache write', value: fmt(tot.cacheWrite) },
    { key: 'req', label: 'Requests', value: String(tot.requests) },
    last
      ? { key: 'last', label: 'Last turn', value: fmt(last.tokens), unit: `${last.seconds}s · ${fmt(last.output / last.seconds)} out/s` }
      : { key: 'last', label: 'Last turn', value: '—' },
  ]

  const controls = (
    // Three sizes: thin line, tiles, tiles with details. + always grows one
    // step and − always shrinks one; each shows only where it can act.
    <Box key="controls" flexDirection={mode === 'pane' ? 'row' : 'column'} alignItems="center" justifyContent="flex-end" paddingX="sm">
      {expanded ? null : <Button key="grow" plain dimColor label="+" onPress={() => update($, isExpanded, () => true)} />}
      <Button
        key="shrink"
        plain
        dimColor
        label="−"
        onPress={() => (expanded ? update($, isExpanded, () => false) : update($, isMinimized, () => true))}
      />
    </Box>
  )

  /** A row of choices: the current one marked, each saved when pressed. */
  const choices = <K extends string>(key: string, title: string, items: [K, string][], current: K, pick: (k: K) => unknown) => (
    <Box key={key} gap="sm" alignItems="center" flexWrap="wrap">
      <Text size="caption" dimColor>{title}</Text>
      {items.map(([k, label]) => (
        <Button key={`${key}-${k}`} plain dimColor={current !== k} label={current === k ? `● ${label}` : label} onPress={() => pick(k)} />
      ))}
    </Box>
  )

  const details = (
    <Box flexDirection="column">
      {mode === 'band' ? strip('detail', detailCells) : <Box flexDirection="column">{detailCells.map(cell)}</Box>}
      <Box key="bar-options" gap="lg" paddingX="sm" paddingY="xs" flexWrap="wrap" alignItems="center">
        {choices('src', 'Bar shows', Object.entries(SOURCE_LABEL) as [BarOptions['source'], string][], opts.source, s =>
          saveBar($, o => ({ ...o, source: s })),
        )}
        {choices(
          'thk',
          'Thickness',
          [
            ['thin', 'Thin'],
            ['medium', 'Medium'],
            ['thick', 'Thick'],
          ],
          opts.thickness,
          t => saveBar($, o => ({ ...o, thickness: t })),
        )}
        {choices(
          'pal',
          'Colors',
          [...(Object.entries(PALETTES).map(([k, p]) => [k, p.name]) as [BarOptions['palette'], string][]), ['custom', 'Custom']],
          opts.palette,
          p => saveBar($, o => ({ ...o, palette: p })),
        )}
        {choices(
          'fill',
          'Bar fills',
          [
            ['used', 'Used'],
            ['remaining', 'Remaining'],
          ],
          opts.fill,
          f => saveBar($, o => ({ ...o, fill: f })),
        )}
        {choices(
          'pos',
          'Position',
          [
            ['band', 'Above prompt'],
            ['pane', 'Side panel'],
          ],
          opts.position,
          p => setPosition($, p),
        )}
        <Button key="arrange-start" plain dimColor label="Arrange tiles" onPress={() => update($, arrange, () => ({ isOn: true, picked: null }))} />
      </Box>
      <Box paddingX="sm" paddingBottom="xs">
        <Text size="caption" dimColor>
          Speed is a 5-minute average. Cost is a local estimate, not your bill. Custom colors: /tokens colors #start
          #middle #end. Blend start: /tokens blend 50. Type /tokens to hide.
        </Text>
      </Box>
    </Box>
  )

  /**
   * The side panel's bar: vertical, as tall as the tiles beside it, filling
   * from the bottom. Drawn as two blocks of color (a faint track, the fill
   * at its foot) so it stretches with the panel on every surface.
   */
  const verticalBar = () => (
    <Box key="vbar" flexDirection="column" alignSelf="stretch" position="relative" paddingY="xs">
      <Box
        flexGrow={1}
        flexDirection="column"
        justifyContent="flex-end"
        width={opts.thickness === 'thick' ? 2 : 1}
        backgroundColor={SVG_TRACK}
      >
        {fillShare > 0 ? <Box height={`${fillShare}%`} backgroundColor={fillColor} /> : null}
      </Box>
      {tooltip(true)}
    </Box>
  )

  if (mode === 'pane') {
    // The panel sits beside the conversation: the tiles nearest it, the bar
    // on the outer edge.
    return (
      <Box flexDirection="column" paddingX="sm">
        {controls}
        <Box gap="sm" alignItems="stretch">
          <Box flexDirection="column" flexGrow={1} flexShrink={1}>
            {shownTiles.map(cell)}
            {arr.isOn ? arrangePanel : null}
            {expanded && !arr.isOn ? details : null}
          </Box>
          {verticalBar()}
        </Box>
      </Box>
    )
  }

  return (
    <Box flexDirection="column" paddingX="sm" overflow="hidden">
      {strip('main', shownTiles, [divider('main-dc'), controls])}
      {arr.isOn ? arrangePanel : null}
      {expanded && !arr.isOn ? details : null}
      <Box>{capacityLine('heading')}</Box>
    </Box>
  )
}

export const register: Register = on => {
  let turnStartedAt = 0
  const warned = new Set<string>()

  /** True the first time a key is seen this load: each warning toasts once. */
  const isFirst = (key: string) => !warned.has(key) && Boolean(warned.add(key))

  on('session.start', async ($, e, next) => {
    const u = await $.session.usage()
    await update($, measure, () => toMeasure(u.context, u.rateLimits, u.cost))
    const saved = parseBarOptions(await $.store.get(BAR_STORE_KEY))
    await update($, barOptions, () => saved)
    const savedLayout = parseLayout(await $.store.get(LAYOUT_STORE_KEY))
    await update($, layout, () => savedLayout)
    await $.command.register({
      name: 'tokens',
      description: 'Show or hide the token meter (/tokens reset, /tokens panel, /tokens colors, /tokens blend)',
    })
    if (saved.position === 'pane') void $.ui.open({ id: PANE_ID, title: PANE_TITLE })
    $.clock.every(60_000, () => {
      void update($, tick, n => n + 1)
    })
    return next(e)
  })

  // Pushed after each main-thread turn and when a rate-limit window moves.
  on('session.measure', async ($, e, next) => {
    const m = toMeasure(e.context, e.rateLimits, e.cost)
    await update($, measure, () => m)
    if ((m.contextPercent ?? 0) >= 80 && isFirst('ctx80')) $.ui.toast(`Chat capacity ${m.contextPercent}% full`)
    for (const l of m.limits) {
      if (l.percentUsed >= 80 && isFirst(`rl-${l.kind}`)) {
        $.ui.toast(`${limitName(l.kind)} at ${l.percentUsed}%`)
      }
    }
    return next(e)
  })

  // Every model request (main thread and subagents) reports its usage here.
  on('turn.step', async function* ($, e, next) {
    const r = yield* next(e)
    const u = r.usage
    if (u) {
      const tokens = u.input_tokens + u.output_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens
      const t = await $.clock.now()
      await update($, totals, s => ({
        input: s.input + u.input_tokens,
        output: s.output + u.output_tokens,
        cacheRead: s.cacheRead + u.cache_read_input_tokens,
        cacheWrite: s.cacheWrite + u.cache_creation_input_tokens,
        requests: s.requests + 1,
      }))
      await update($, samples, s => [...s.filter(x => t - x.t < RATE_WINDOW_MS), { t, tokens }].slice(-MAX_SAMPLES))
    }
    return r
  })

  on('prompt.submit', async ($, e, next) => {
    turnStartedAt = await $.clock.now()
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const r = await next(e)
    const u = r.usage
    if (u && turnStartedAt) {
      const seconds = Math.max(1, Math.round(((await $.clock.now()) - turnStartedAt) / 1000))
      const tokens = u.input_tokens + u.output_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens
      await update($, lastTurn, () => ({ tokens, output: u.output_tokens, seconds }))
    }
    return r
  })

  on('command.run', { command: 'tokens' }, async ($, e, next) => {
    const [sub = '', ...rest] = e.args.trim().split(/\s+/)
    if (sub === 'reset') {
      await update($, totals, () => ZERO)
      await update($, samples, () => [])
      await update($, lastTurn, () => null)
      return { text: 'Token meter counts reset.' }
    }
    if (sub === 'panel') {
      const now = parseBarOptions(await read($, barOptions))
      const next2 = now.position === 'pane' ? 'band' : 'pane'
      await setPosition($, next2)
      return { text: next2 === 'pane' ? 'Token meter moved to a side panel.' : 'Token meter moved above the prompt.' }
    }
    if (sub === 'colors') {
      const picked = rest.slice(0, 3).map(c => (c.startsWith('#') ? c : `#${c}`))
      if (picked.length !== 3 || !picked.every(isHex)) {
        return { text: 'Give three colors, start, middle and end: /tokens colors #3FA46A #D97757 #D64545' }
      }
      await saveBar($, o => ({ ...o, palette: 'custom', customColors: picked as [string, string, string] }))
      return { text: `Custom colors set: ${picked.join(', ')}.` }
    }
    if (sub === 'blend') {
      const n = Number(rest[0])
      if (!Number.isFinite(n) || n < 0 || n > 90) return { text: 'Give a percentage from 0 to 90: /tokens blend 50' }
      await saveBar($, o => ({ ...o, blendStart: Math.round(n) }))
      return { text: `The bar now starts blending at ${Math.round(n)}%.` }
    }
    const hidden = await update($, isHidden, v => !v)
    return { text: hidden ? 'Token meter hidden. /tokens to show it again.' : 'Token meter shown.' }
  })

  // Closing the side panel by hand puts the gauge back above the prompt.
  on('ui.close', async ($, e, next) => {
    if (e.id === PANE_ID && e.origin === 'person') await saveBar($, o => ({ ...o, position: 'band' }))
    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey || (await read($, isHidden))) return next(e)
    // In side-panel mode the band stays empty, but only while the panel is
    // really on screen: if it was never placed, or another pane hides it, the
    // gauge shows here instead so it never disappears.
    if (parseBarOptions(await read($, barOptions)).position === 'pane') {
      const ours = (await $.ui.panes()).find(p => p.id === PANE_ID)
      if (ours && ours.isPlaced && ours.isShown) return next(e)
    }
    return drawGauge($, e, 'band')
  })

  on('ui.render', { component: 'Pane', requestId: PANE_ID }, async ($, e) => drawGauge($, e, 'pane'))
}
