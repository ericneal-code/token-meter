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

const DEFAULT_BAR: BarOptions = { source: 'five_hour', thickness: 'medium' }
const barOptions = atom({ plugin: 'token-meter', key: 'barOptions' } as const, DEFAULT_BAR)
/** The `$.store` key the bar options are saved under, so they outlive a session. */
const BAR_STORE_KEY = 'barOptions'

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

/** Reads saved options, keeping only values this version knows. */
const parseBarOptions = (raw: unknown): BarOptions => {
  const o = (raw ?? {}) as Partial<Record<keyof BarOptions, unknown>>
  return {
    source: o.source === 'seven_day' || o.source === 'context' || o.source === 'five_hour' ? o.source : DEFAULT_BAR.source,
    thickness: o.thickness === 'thin' || o.thickness === 'thick' || o.thickness === 'medium' ? o.thickness : DEFAULT_BAR.thickness,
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

/** The bar's colour: green to 70%, orange to 90%, red from 90% to 100%. */
const barColor = (pct: number) => (pct >= 90 ? ('error' as const) : pct >= 70 ? ('claude' as const) : ('success' as const))

/** The bar's colours as an image draws them (it cannot read theme keys). */
const SVG_COLORS = { success: '#3FA46A', claude: '#D97757', error: '#D64545' } as const
/** The unused part of the bar: a grey that reads on light and dark grounds. */
const SVG_TRACK = 'rgba(128,128,128,0.22)'
/** The rule between cells, and its height in pixels: about a label plus a value. */
const SVG_RULE = 'rgba(128,128,128,0.45)'
const DIVIDER_HEIGHT = 30
const DIVIDER_WIDTH = 9

/** Mixes two `#rrggbb` colours, `t` from 0 (all `a`) to 1 (all `b`). */
const mix = (a: string, b: string, t: number): string => {
  const ch = (hex: string, i: number) => parseInt(hex.slice(1 + i * 2, 3 + i * 2), 16)
  const out = [0, 1, 2].map(i => Math.round(ch(a, i) + (ch(b, i) - ch(a, i)) * t))
  return `#${out.map(v => v.toString(16).padStart(2, '0')).join('')}`
}

/** The bar's one colour: green to 50%, blending to orange by 75%, then to red at 100%. */
const blendColor = (pct: number): string => {
  if (pct <= 50) return SVG_COLORS.success
  if (pct <= 75) return mix(SVG_COLORS.success, SVG_COLORS.claude, (pct - 50) / 25)
  return mix(SVG_COLORS.claude, SVG_COLORS.error, Math.min(1, (pct - 75) / 25))
}

/** A number's colour: plain until 70%, then the bar's. */
const alertColor = (pct: number | undefined) => (pct === undefined || pct < 70 ? undefined : barColor(pct))

const toMeasure = (context: SessionContextUsage, limits: SessionRateLimit[], cost?: SessionCost): Measure => ({
  contextTokens: context.tokens,
  contextWindow: context.window,
  contextPercent: context.percent,
  limits: limits.map(l => ({ kind: l.kind, percentUsed: l.percentUsed, resetsAt: l.resetsAt })),
  costUsd: cost?.usd,
})

/** A cell of the strip: its label, its number and the unit beside it. */
type Cell = { key: string; label: string; value: string; unit?: string; color?: string }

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
    await $.command.register({ name: 'tokens', description: 'Show or hide the token meter (/tokens reset clears counts)' })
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
    if (e.args.trim() === 'reset') {
      await update($, totals, () => ZERO)
      await update($, samples, () => [])
      await update($, lastTurn, () => null)
      return { text: 'Token meter counts reset.' }
    }
    const hidden = await update($, isHidden, v => !v)
    return { text: hidden ? 'Token meter hidden. /tokens to show it again.' : 'Token meter shown.' }
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey || (await read($, isHidden))) return next(e)

    const { Box, Button, Text, Svg } = $.ui.resolve(e)
    const m = await read($, measure)
    await read($, tick)
    const now = await $.clock.now()
    const pct = m?.contextPercent

    // What the bar tracks is the person's choice; a limit this account does
    // not report (an API-key account has none) falls back to chat capacity.
    const opts = await read($, barOptions)
    const chosen = opts.source === 'context' ? undefined : m?.limits.find(l => l.kind === opts.source)
    const barPct = chosen ? chosen.percentUsed : pct
    const barLabel = chosen ? SOURCE_LABEL[opts.source] : SOURCE_LABEL.context

    /**
     * One continuous bar across the width: the used share in one solid colour
     * blended from green to orange to red by how full it is, the rest faint.
     */
    const capacityLine = (size: 'body' | 'heading') => {
      const p = barPct ?? 0
      const share = Math.max(0, Math.min(100, p))

      // Graphical surfaces draw text rules as hairlines, so they get a real bar.
      if (e.surface !== 'terminal') {
        // Not `h`: that name is the JSX factory, and shadowing it breaks every element below.
        const [full, mini] = THICKNESS[opts.thickness]
        const thickness = size === 'heading' ? full : mini
        const r = thickness / 2
        const used =
          share > 0 ? `<rect width="${share * 10}" height="${thickness}" rx="${r}" fill="${blendColor(p)}"/>` : ''
        const source =
          `<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="${thickness}" viewBox="0 0 1000 ${thickness}" preserveAspectRatio="none">` +
          `<rect width="1000" height="${thickness}" rx="${r}" fill="${SVG_TRACK}"/>${used}</svg>`
        return (
          <Box key={`line-${size}`} flexGrow={1} overflow="hidden">
            <Svg source={source} height={thickness} alt={`${barLabel} ${Math.round(share)}% used`} />
          </Box>
        )
      }

      const glyphs = '━'.repeat(600)
      return (
        <Box key={`line-${size}`} flexGrow={1} overflow="hidden">
          {share > 0 ? (
            <Box width={`${share}%`} overflow="hidden">
              <Text size={size} color={barColor(p)} wrap="clip">{glyphs}</Text>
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

    const [tot, smp, last, expanded] = [
      await read($, totals),
      await read($, samples),
      await read($, lastTurn),
      await read($, isExpanded),
    ]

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
        // centred in an image wide enough that the surface keeps it.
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
      <Box key={c.key} flexDirection="column" flexGrow={1} flexShrink={1} paddingX="sm">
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
        color: alertColor(pct),
      },
      { key: 'used', label: 'Session', value: fmt(used), unit: 'tokens' },
      { key: 'rate', label: 'Speed', value: fmt(perMin), unit: '/min' },
      ...(m?.costUsd !== undefined ? [{ key: 'cost', label: 'Cost', value: `$${m.costUsd.toFixed(2)}`, unit: 'est.' }] : []),
      ...limits.map(l => ({
        key: l.kind,
        label: limitName(l.kind),
        value: `${l.percentUsed}%`,
        unit: resetIn(l.resetsAt, now) || undefined,
        color: alertColor(l.percentUsed),
      })),
    ]

    // The person's arrangement: their order, minus the tiles they hid.
    const lay = await read($, layout)
    const arr = await read($, arrange)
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
      <Box key="controls" flexDirection="column" alignItems="center" paddingX="sm">
        {expanded ? null : (
          <Button key="grow" plain dimColor label="+" onPress={() => update($, isExpanded, () => true)} />
        )}
        <Button
          key="shrink"
          plain
          dimColor
          label="−"
          onPress={() => (expanded ? update($, isExpanded, () => false) : update($, isMinimized, () => true))}
        />
      </Box>
    )

    return (
      <Box flexDirection="column" paddingX="sm" overflow="hidden">
        {strip('main', shownTiles, [divider('main-dc'), controls])}
        {arr.isOn ? arrangePanel : null}
        {expanded && !arr.isOn ? (
          <Box flexDirection="column">
            {strip('detail', detailCells)}
            <Box key="bar-options" gap="lg" paddingX="sm" paddingY="xs" flexWrap="wrap" alignItems="center">
              <Box key="opt-source" gap="sm" alignItems="center">
                <Text size="caption" dimColor>Bar shows</Text>
                {(['five_hour', 'seven_day', 'context'] as const).map(s => (
                  <Button
                    key={`src-${s}`}
                    plain
                    dimColor={opts.source !== s}
                    label={opts.source === s ? `● ${SOURCE_LABEL[s]}` : SOURCE_LABEL[s]}
                    onPress={async () => {
                      const nextOpts = await update($, barOptions, o => ({ ...o, source: s }))
                      await $.store.set(BAR_STORE_KEY, nextOpts)
                    }}
                  />
                ))}
              </Box>
              <Box key="opt-thickness" gap="sm" alignItems="center">
                <Text size="caption" dimColor>Thickness</Text>
                {(['thin', 'medium', 'thick'] as const).map(t => (
                  <Button
                    key={`thk-${t}`}
                    plain
                    dimColor={opts.thickness !== t}
                    label={`${opts.thickness === t ? '● ' : ''}${t[0]!.toUpperCase()}${t.slice(1)}`}
                    onPress={async () => {
                      const nextOpts = await update($, barOptions, o => ({ ...o, thickness: t }))
                      await $.store.set(BAR_STORE_KEY, nextOpts)
                    }}
                  />
                ))}
              </Box>
              <Button
                key="arrange-start"
                plain
                dimColor
                label="Arrange tiles"
                onPress={() => update($, arrange, () => ({ isOn: true, picked: null }))}
              />
            </Box>
            <Box paddingX="sm" paddingBottom="xs">
              <Text size="caption" dimColor>
                Speed is a 5-minute average. Cost is a local estimate, not your bill. Type /tokens to hide.
              </Text>
            </Box>
          </Box>
        ) : null}
        <Box>{capacityLine('heading')}</Box>
      </Box>
    )
  })
}
