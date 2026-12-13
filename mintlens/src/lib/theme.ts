import type { TextStyle } from 'react-native'

import type { QuickRiskLevel, RiskSeverity, RiskVerdict } from '@/lib/api/contract'

/** MintLens is dark-only: one palette, tuned for OLED and for reading a verdict at a glance. */
export const colors = {
  bg: '#05080F',
  bgElevated: '#0A101C',
  card: '#0D1524',
  cardAlt: '#121C30',
  border: '#18233B',
  borderStrong: '#27365A',
  text: '#F2F6FC',
  textSecondary: '#A9B6CC',
  // Captions sit at 11–12 px on dark cards: muted text keeps ≥4.5:1 on every surface, faint (icons, placeholders) ≥3:1.
  textMuted: '#7A8AA4',
  textFaint: '#5E6E8A',
  mint: '#3DF5B6',
  cyan: '#2BD9F5',
  violet: '#9A7BFF',
  safe: '#3DF5B6',
  caution: '#FFC043',
  danger: '#FF5470',
  unknown: '#8C9BB5',
  info: '#6FA8FF',
  black: '#000000',
  white: '#FFFFFF',
} as const

export const gradients = {
  brand: [colors.mint, colors.cyan] as const,
  brandWide: [colors.mint, colors.cyan, colors.violet] as const,
  card: ['#101A2E', '#0B1220'] as const,
}

export const radius = { xs: 6, sm: 10, md: 14, lg: 18, xl: 24, pill: 999 } as const

export const space = { xs: 4, sm: 8, md: 12, lg: 16, xl: 20, xxl: 28 } as const

export function verdictColor(verdict: RiskVerdict | null | undefined): string {
  switch (verdict) {
    case 'SAFE':
      return colors.safe
    case 'CAUTION':
      return colors.caution
    case 'DANGER':
      return colors.danger
    default:
      return colors.unknown
  }
}

/** Short label shown to users. "SAFE" is deliberately worded as "LOW RISK" — nothing on-chain is safe. */
export function verdictLabel(verdict: RiskVerdict | null | undefined): string {
  switch (verdict) {
    case 'SAFE':
      return 'LOW RISK'
    case 'CAUTION':
      return 'CAUTION'
    case 'DANGER':
      return 'HIGH RISK'
    default:
      return 'UNKNOWN'
  }
}

export function severityColor(severity: RiskSeverity): string {
  switch (severity) {
    case 'pass':
      return colors.safe
    case 'warn':
      return colors.caution
    case 'fail':
      return colors.danger
    default:
      return colors.info
  }
}

export function quickRiskColor(level: QuickRiskLevel): string {
  return level === 'high' ? colors.danger : level === 'warn' ? colors.caution : colors.safe
}

export function changeColor(value: number | null | undefined): string {
  if (value === null || value === undefined || value === 0) return colors.textSecondary
  return value > 0 ? colors.safe : colors.danger
}

/** Adds an alpha channel to a #RRGGBB colour. */
export function alpha(hex: string, opacity: number): string {
  const a = Math.round(Math.min(1, Math.max(0, opacity)) * 255)
    .toString(16)
    .padStart(2, '0')
  return `${hex}${a}`
}

/**
 * Space Grotesk carries the brand voice (headlines and every number); body copy stays
 * on the system face for legibility. Each weight is its own family on Android, so
 * these styles never combine `fontFamily` with `fontWeight`.
 */
export const font = {
  medium: 'SpaceGrotesk_500Medium',
  semibold: 'SpaceGrotesk_600SemiBold',
  bold: 'SpaceGrotesk_700Bold',
} as const

export const type = {
  display: { fontSize: 34, lineHeight: 39, fontFamily: font.bold, letterSpacing: -0.8, color: colors.text },
  h1: { fontSize: 26, lineHeight: 32, fontFamily: font.bold, letterSpacing: -0.5, color: colors.text },
  h2: { fontSize: 20, lineHeight: 26, fontFamily: font.bold, letterSpacing: -0.3, color: colors.text },
  h3: { fontSize: 16, lineHeight: 22, fontFamily: font.semibold, color: colors.text },
  body: { fontSize: 15, lineHeight: 21, fontWeight: '400', color: colors.textSecondary },
  bodyStrong: { fontSize: 15, lineHeight: 21, fontWeight: '600', color: colors.text },
  small: { fontSize: 13, lineHeight: 18, fontWeight: '400', color: colors.textSecondary },
  smallStrong: { fontSize: 13, lineHeight: 18, fontWeight: '600', color: colors.text },
  caption: { fontSize: 11.5, lineHeight: 15, fontWeight: '500', color: colors.textMuted },
  label: {
    fontSize: 11,
    lineHeight: 14,
    fontWeight: '700',
    letterSpacing: 1.1,
    color: colors.textMuted,
    textTransform: 'uppercase',
  },
  number: {
    fontSize: 15,
    lineHeight: 20,
    fontFamily: font.semibold,
    color: colors.text,
    fontVariant: ['tabular-nums'],
  },
  mono: { fontSize: 12.5, lineHeight: 17, fontFamily: 'monospace', color: colors.textSecondary },
} as const satisfies Record<string, TextStyle>

export type TypeVariant = keyof typeof type
