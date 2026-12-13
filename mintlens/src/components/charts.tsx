import { useRef, useState } from 'react'
import { Pressable, StyleSheet, View, type GestureResponderEvent, type LayoutChangeEvent } from 'react-native'
import Svg, { Circle, Defs, Line, LinearGradient, Path, Rect, Stop } from 'react-native-svg'

import { Skeleton, Txt } from '@/components/ui'
import type { ChartRange } from '@/lib/api/contract'
import { fmtPct, fmtPrice } from '@/lib/format'
import { haptic } from '@/lib/haptics'
import { useTicker } from '@/lib/hooks'
import { changeColor, colors } from '@/lib/theme'

type Candle = [number, number, number, number, number, number]

function linePath(
  values: number[],
  width: number,
  height: number,
  padY: number,
): { line: string; area: string; xs: number[]; ys: number[] } {
  const min = Math.min(...values)
  const max = Math.max(...values)
  const span = max - min || Math.abs(max) || 1
  const stepX = values.length > 1 ? width / (values.length - 1) : 0
  const xs = values.map((_, i) => i * stepX)
  const ys = values.map((v) => padY + (1 - (v - min) / span) * (height - padY * 2))
  const line = xs.map((x, i) => `${i === 0 ? 'M' : 'L'} ${x.toFixed(1)} ${ys[i].toFixed(1)}`).join(' ')
  const area = `${line} L ${width.toFixed(1)} ${height} L 0 ${height} Z`
  return { line, area, xs, ys }
}

/** Tiny trend line for lists and cards. */
export function Sparkline({
  color,
  data,
  fill = true,
  height = 32,
  width = 84,
}: {
  color?: string
  data: number[]
  fill?: boolean
  height?: number
  width?: number
}) {
  const values = data.filter((v) => Number.isFinite(v))
  if (values.length < 2) return <View style={{ width, height }} />
  const stroke = color ?? changeColor(values[values.length - 1] - values[0])
  const { area, line } = linePath(values, width, height, 3)
  const id = `spark-${stroke.replace('#', '')}`
  return (
    <Svg height={height} width={width}>
      {fill ? (
        <>
          <Defs>
            <LinearGradient id={id} x1="0" x2="0" y1="0" y2="1">
              <Stop offset="0" stopColor={stroke} stopOpacity={0.28} />
              <Stop offset="1" stopColor={stroke} stopOpacity={0} />
            </LinearGradient>
          </Defs>
          <Path d={area} fill={`url(#${id})`} />
        </>
      ) : null}
      <Path d={line} fill="none" stroke={stroke} strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} />
    </Svg>
  )
}

/** Each range's span and candle size in seconds, matching the API's OHLCV settings. */
const RANGE_SECONDS: Record<ChartRange, { span: number; candle: number }> = {
  '1H': { span: 3_600, candle: 60 },
  '6H': { span: 21_600, candle: 300 },
  '1D': { span: 86_400, candle: 900 },
  '1W': { span: 604_800, candle: 3_600 },
  '1M': { span: 2_592_000, candle: 14_400 },
}

/**
 * What the change next to the price covers, in the words the market figures above the chart use. Kept short: the
 * readout row also holds the price and the candle count, and must fit a 360 dp screen at a large font size.
 */
const RANGE_SCOPE: Record<ChartRange, string> = {
  '1H': '1h',
  '6H': '6h',
  '1D': '24h',
  '1W': '7d',
  '1M': '30d',
}

/**
 * Keeps the candles that fall inside the selected range, counted back from now (or from the newest
 * candle, should the phone's clock run behind the data). The source skips intervals without trades,
 * so a fixed number of candles can reach further back than the range: 96 fifteen-minute candles
 * with four gaps cover 24¾ hours, not 24.
 */
function withinRange(candles: Candle[], range: ChartRange, nowSeconds: number): Candle[] {
  if (candles.length === 0) return candles
  const { candle, span } = RANGE_SECONDS[range]
  const end = Math.max(candles[candles.length - 1][0] + candle, nowSeconds)
  return candles.filter((c) => c[0] >= end - span)
}

/** The candles a chart of `range` draws: the priced ones inside the range. */
function usableCandles(candles: Candle[] | undefined, range: ChartRange, nowSeconds: number): Candle[] {
  return withinRange(
    (candles ?? []).filter((c) => Number.isFinite(c[4]) && c[4] > 0),
    range,
    nowSeconds,
  )
}

/** Whether `candles` can draw a chart of `range`: a line needs two priced candles inside the range. */
export function canDraw(candles: Candle[] | undefined, range: ChartRange, nowSeconds: number): boolean {
  return usableCandles(candles, range, nowSeconds).length >= 2
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const pad2 = (n: number) => String(n).padStart(2, '0')

function formatTime(unixSeconds: number, range: ChartRange): string {
  const d = new Date(unixSeconds * 1000)
  const clock = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`
  if (range === '1H' || range === '6H') return clock
  return `${MONTHS[d.getMonth()]} ${d.getDate()}${range === '1M' ? '' : `, ${clock}`}`
}

/**
 * Price chart from CoinGecko on-chain OHLCV. Press and drag to scrub: the header
 * switches to the price and time under your finger.
 */
export function PriceChart({
  candles,
  failed = false,
  height = 188,
  livePrice = null,
  liveChange24h = null,
  loading,
  onRetry,
  range,
}: {
  candles: Candle[] | undefined
  /** The request failed (rate limit, offline) — different from a token that simply has no trades yet. */
  failed?: boolean
  height?: number
  /**
   * The market's current price and 24h change, as the screen's header shows them. While no candle is picked the
   * chart shows these (the change on the 1D range only), so one screen never states two prices or two 24h moves.
   */
  livePrice?: number | null
  liveChange24h?: number | null
  loading: boolean
  onRetry?: () => void
  range: ChartRange
}) {
  const [width, setWidth] = useState(0)
  const [active, setActive] = useState<number | null>(null)
  // The last detent felt while scrubbing (see `scrub`).
  const detent = useRef<number | null>(null)
  const now = useTicker(60_000)

  const onLayout = (event: LayoutChangeEvent) => setWidth(Math.round(event.nativeEvent.layout.width))
  const usable = usableCandles(candles, range, now / 1000)
  const closes = usable.map((c) => c[4])
  const ready = width > 0 && closes.length >= 2

  const volumeHeight = Math.round(height * 0.2)
  const plotHeight = height - volumeHeight
  const geometry = ready ? linePath(closes, width, plotHeight, 12) : null

  // The range's change runs from the price as the range opened (the first candle's open) to the
  // newest close, the same span as the market's own "24h" figure on the 1D range.
  const firstOpen = usable[0]?.[1]
  const opening = firstOpen !== undefined && Number.isFinite(firstOpen) && firstOpen > 0 ? firstOpen : closes[0]
  const last = closes[closes.length - 1]
  const scrubbing = active !== null && active < closes.length
  const shownIndex = scrubbing ? active : closes.length - 1
  const shown = usable[shownIndex]
  const candleChange = ready && opening > 0 ? ((shown[4] - opening) / opening) * 100 : null
  // At rest the header repeats the market's own figures; the candles take over only under the finger.
  const marketPrice = livePrice !== null && Number.isFinite(livePrice) && livePrice > 0 ? livePrice : null
  const marketChange = range === '1D' && liveChange24h !== null && Number.isFinite(liveChange24h) ? liveChange24h : null
  const price = scrubbing ? shown[4] : (marketPrice ?? shown?.[4])
  const change = scrubbing ? candleChange : (marketChange ?? candleChange)
  const restingChange = marketChange ?? (ready && opening > 0 ? ((last - opening) / opening) * 100 : null)
  const tone = ready ? changeColor(restingChange) : colors.textSecondary
  const lineColor = tone === colors.textSecondary ? colors.cyan : tone
  const maxVolume = Math.max(1, ...usable.map((c) => c[5] || 0))
  const barWidth = ready ? Math.max(1, width / usable.length - 1) : 0

  function scrub(event: GestureResponderEvent) {
    if (!ready) return
    const x = Math.min(width, Math.max(0, event.nativeEvent.locationX))
    const index = Math.round((x / width) * (closes.length - 1))
    if (index === active) return
    setActive(index)
    // About 24 detents across the chart, felt as the finger moves, not a buzz on every one of hundreds of candles.
    const step = Math.max(1, Math.ceil(closes.length / 24))
    const next = Math.floor(index / step)
    if (next !== detent.current) {
      detent.current = next
      haptic.tap()
    }
  }

  function release() {
    detent.current = null
    setActive(null)
  }

  return (
    <View>
      <View style={styles.readout}>
        {ready ? (
          <>
            <Txt style={styles.readoutPrice} variant="number">
              {fmtPrice(price)}
            </Txt>
            {/* The change across exactly the selected range, labelled with that range. */}
            <Txt color={changeColor(change)} variant="smallStrong">
              {/* The market's figure in the header's own format, so the two read identically. */}
              {fmtPct(change, !scrubbing && marketChange !== null ? 1 : 2)}
            </Txt>
            <Txt numberOfLines={1} style={styles.readoutScope} variant="caption">
              {scrubbing ? 'from start' : RANGE_SCOPE[range]}
            </Txt>
            <View style={{ flex: 1 }} />
            <Txt variant="caption">{scrubbing ? formatTime(shown[0], range) : `${usable.length} candles`}</Txt>
          </>
        ) : (
          <Txt variant="caption">
            {loading
              ? 'Loading price history…'
              : failed
                ? 'Price history did not load'
                : 'No price history for this range yet'}
          </Txt>
        )}
      </View>

      <View
        onLayout={onLayout}
        onMoveShouldSetResponder={() => ready}
        onResponderGrant={scrub}
        onResponderMove={scrub}
        onResponderRelease={release}
        onResponderTerminate={release}
        onResponderTerminationRequest={() => false}
        onStartShouldSetResponder={() => ready}
        style={{ height }}
      >
        {geometry ? (
          <Svg height={height} width={width}>
            <Defs>
              <LinearGradient id="price-area" x1="0" x2="0" y1="0" y2="1">
                <Stop offset="0" stopColor={lineColor} stopOpacity={0.3} />
                <Stop offset="1" stopColor={lineColor} stopOpacity={0} />
              </LinearGradient>
            </Defs>
            {usable.map((candle, i) => {
              const h = Math.max(1, ((candle[5] || 0) / maxVolume) * (volumeHeight - 4))
              return (
                <Rect
                  fill={candle[4] >= candle[1] ? colors.safe : colors.danger}
                  height={h}
                  key={candle[0]}
                  opacity={0.28}
                  width={barWidth}
                  x={geometry.xs[i] - barWidth / 2}
                  y={height - h}
                />
              )
            })}
            <Path d={geometry.area} fill="url(#price-area)" />
            <Path
              d={geometry.line}
              fill="none"
              stroke={lineColor}
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2.2}
            />
            {scrubbing ? (
              <Line
                stroke={colors.borderStrong}
                strokeDasharray="4 4"
                strokeWidth={1}
                x1={geometry.xs[shownIndex]}
                x2={geometry.xs[shownIndex]}
                y1={0}
                y2={height}
              />
            ) : null}
            <Circle cx={geometry.xs[shownIndex]} cy={geometry.ys[shownIndex]} fill={lineColor} opacity={0.25} r={8} />
            <Circle cx={geometry.xs[shownIndex]} cy={geometry.ys[shownIndex]} fill={colors.white} r={3.2} />
          </Svg>
        ) : loading ? (
          <Skeleton height={height - 8} radius={14} />
        ) : (
          <View style={styles.empty}>
            <Txt variant="small">
              {failed ? 'The data source is busy right now.' : 'Not enough trades to draw a chart.'}
            </Txt>
            {failed && onRetry ? (
              <Pressable accessibilityRole="button" hitSlop={10} onPress={onRetry} style={{ marginTop: 10 }}>
                <Txt color={colors.mint} variant="smallStrong">
                  Try again
                </Txt>
              </Pressable>
            ) : null}
          </View>
        )}
      </View>

      {ready ? (
        <View style={styles.extremes}>
          <Txt variant="caption">Low {fmtPrice(Math.min(...closes))}</Txt>
          <Txt variant="caption">High {fmtPrice(Math.max(...closes))}</Txt>
        </View>
      ) : null}
    </View>
  )
}

/** Horizontal share bar, e.g. buys vs sells or holder distribution. */
export function ShareBar({ height = 10, parts }: { height?: number; parts: { color: string; value: number }[] }) {
  const total = parts.reduce((sum, part) => sum + Math.max(0, part.value), 0)
  if (total <= 0) return <View style={[styles.bar, { height }]} />
  return (
    <View style={[styles.bar, { height }]}>
      {parts.map((part, i) =>
        part.value > 0 ? <View key={i} style={{ flex: part.value / total, backgroundColor: part.color }} /> : null,
      )}
    </View>
  )
}

const styles = StyleSheet.create({
  readout: { flexDirection: 'row', alignItems: 'baseline', gap: 8, minHeight: 28, marginBottom: 6 },
  readoutPrice: { fontSize: 19, lineHeight: 25 },
  readoutScope: { flexShrink: 1 },
  empty: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  extremes: { flexDirection: 'row', justifyContent: 'space-between', marginTop: 6 },
  bar: { flexDirection: 'row', borderRadius: 999, overflow: 'hidden', backgroundColor: colors.cardAlt, gap: 2 },
})
