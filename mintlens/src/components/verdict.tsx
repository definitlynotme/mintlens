import { StyleSheet, Text, View } from 'react-native'
import Svg, { Circle, Defs, Line, LinearGradient, Path, Stop } from 'react-native-svg'

import type { RiskVerdict } from '@/lib/api/contract'
import { useCountUp } from '@/lib/hooks'
import { alpha, colors, font, radius, verdictColor, verdictLabel } from '@/lib/theme'

const START_DEG = 135
const SWEEP_DEG = 270

function polar(cx: number, cy: number, r: number, deg: number): [number, number] {
  const rad = (deg * Math.PI) / 180
  return [cx + r * Math.cos(rad), cy + r * Math.sin(rad)]
}

function arc(cx: number, cy: number, r: number, fromDeg: number, toDeg: number): string {
  const [sx, sy] = polar(cx, cy, r, fromDeg)
  const [ex, ey] = polar(cx, cy, r, toDeg)
  return `M ${sx.toFixed(2)} ${sy.toFixed(2)} A ${r} ${r} 0 ${toDeg - fromDeg > 180 ? 1 : 0} 1 ${ex.toFixed(2)} ${ey.toFixed(2)}`
}

const GRADIENT: Record<RiskVerdict, readonly [string, string]> = {
  SAFE: ['#2BD9F5', '#3DF5B6'],
  CAUTION: ['#FF8A3D', '#FFC043'],
  DANGER: ['#B5179E', '#FF5470'],
  UNKNOWN: ['#465673', '#8C9BB5'],
}

/**
 * The verdict dial. The arc and the number are driven by the same animated value,
 * so the gauge can never disagree with the score it shows.
 */
export function VerdictGauge({
  animate = true,
  score,
  size = 196,
  verdict,
}: {
  animate?: boolean
  score: number
  size?: number
  verdict: RiskVerdict
}) {
  const animated = useCountUp(verdict === 'UNKNOWN' ? 0 : score, animate ? 950 : 0)
  const color = verdictColor(verdict)
  const stroke = Math.round(size * 0.072)
  const center = size / 2
  const r = center - stroke / 2 - 8
  const progress = Math.min(1, Math.max(0, animated / 100))
  const endDeg = START_DEG + SWEEP_DEG * progress
  const [dotX, dotY] = polar(center, center, r, endDeg)
  const [from, to] = GRADIENT[verdict]
  const ticks = Array.from({ length: 11 }, (_, i) => START_DEG + (SWEEP_DEG / 10) * i)

  return (
    <View
      accessibilityLabel={`${verdictLabel(verdict)}, score ${score} out of 100`}
      accessibilityRole="image"
      style={{ width: size, height: size }}
    >
      <Svg height={size} width={size}>
        <Defs>
          <LinearGradient id="gauge" x1="0" x2="1" y1="1" y2="0">
            <Stop offset="0" stopColor={from} />
            <Stop offset="1" stopColor={to} />
          </LinearGradient>
        </Defs>
        <Circle cx={center} cy={center} fill={alpha(color, 0.05)} r={r - stroke} />
        {ticks.map((deg) => {
          const [x1, y1] = polar(center, center, r - stroke / 2 - 5, deg)
          const [x2, y2] = polar(center, center, r - stroke / 2 - 10, deg)
          return (
            <Line
              key={deg}
              stroke={colors.borderStrong}
              strokeLinecap="round"
              strokeWidth={1.5}
              x1={x1}
              x2={x2}
              y1={y1}
              y2={y2}
            />
          )
        })}
        <Path
          d={arc(center, center, r, START_DEG, START_DEG + SWEEP_DEG)}
          fill="none"
          stroke={colors.cardAlt}
          strokeLinecap="round"
          strokeWidth={stroke}
        />
        {progress > 0.004 ? (
          <>
            <Path
              d={arc(center, center, r, START_DEG, endDeg)}
              fill="none"
              opacity={0.2}
              stroke={color}
              strokeLinecap="round"
              strokeWidth={stroke + 10}
            />
            <Path
              d={arc(center, center, r, START_DEG, endDeg)}
              fill="none"
              stroke="url(#gauge)"
              strokeLinecap="round"
              strokeWidth={stroke}
            />
            <Circle cx={dotX} cy={dotY} fill={colors.white} r={stroke * 0.3} />
          </>
        ) : null}
      </Svg>
      <View pointerEvents="none" style={styles.center}>
        <Text
          allowFontScaling={false}
          style={[styles.score, { fontSize: Math.round(size * 0.3), lineHeight: Math.round(size * 0.33) }]}
        >
          {verdict === 'UNKNOWN' ? '—' : Math.round(animated)}
        </Text>
        <Text allowFontScaling={false} style={styles.outOf}>
          / 100
        </Text>
        <View style={[styles.gaugeLabel, { backgroundColor: alpha(color, 0.14), borderColor: alpha(color, 0.45) }]}>
          <Text allowFontScaling={false} style={[styles.gaugeLabelText, { color }]}>
            {verdictLabel(verdict)}
          </Text>
        </View>
      </View>
    </View>
  )
}

/** Compact verdict pill for lists, history and cards. */
export function VerdictBadge({
  score,
  size = 'md',
  verdict,
}: {
  score?: number | null
  size?: 'sm' | 'md'
  verdict: RiskVerdict
}) {
  const color = verdictColor(verdict)
  const small = size === 'sm'
  return (
    <View
      style={[
        styles.badge,
        small && styles.badgeSm,
        { backgroundColor: alpha(color, 0.12), borderColor: alpha(color, 0.4) },
      ]}
    >
      <View style={[styles.dot, { backgroundColor: color }]} />
      <Text maxFontSizeMultiplier={1.15} style={[styles.badgeText, small && { fontSize: 10.5 }, { color }]}>
        {verdictLabel(verdict)}
        {score !== null && score !== undefined && verdict !== 'UNKNOWN' ? ` · ${score}` : ''}
      </Text>
    </View>
  )
}

const styles = StyleSheet.create({
  center: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    alignItems: 'center',
    justifyContent: 'center',
    paddingTop: 6,
  },
  score: { color: colors.text, fontFamily: font.bold, letterSpacing: -2 },
  outOf: { color: colors.textMuted, fontFamily: font.medium, fontSize: 12, marginTop: -4 },
  gaugeLabel: {
    marginTop: 8,
    paddingHorizontal: 10,
    height: 24,
    borderRadius: radius.pill,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  gaugeLabelText: { fontFamily: font.bold, fontSize: 11.5, letterSpacing: 1 },
  badge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 9,
    height: 24,
    borderRadius: radius.pill,
    borderWidth: 1,
    alignSelf: 'flex-start',
  },
  badgeSm: { height: 20, paddingHorizontal: 7, gap: 5 },
  dot: { width: 6, height: 6, borderRadius: 3 },
  badgeText: { fontFamily: font.bold, fontSize: 11.5, letterSpacing: 0.5 },
})
