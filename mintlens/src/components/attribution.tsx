import Ionicons from '@expo/vector-icons/Ionicons'
import * as Linking from 'expo-linking'
import { Pressable, StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native'

import { Txt } from '@/components/ui'
import { ATTRIBUTION, type DataTier } from '@/lib/api/contract'
import { colors, radius, space } from '@/lib/theme'

const TIER_LABEL: Record<DataTier, string> = {
  analyst: 'CoinGecko Analyst API',
  demo: 'CoinGecko Demo API',
  keyless: 'GeckoTerminal public API',
}

function open(url: string) {
  Linking.openURL(url).catch(() => undefined)
}

/**
 * CoinGecko / GeckoTerminal attribution. Rendered on every screen that shows
 * market or on-chain data, with links back to the source.
 */
export function Attribution({ style, tier }: { style?: StyleProp<ViewStyle>; tier?: DataTier | null }) {
  return (
    <View style={[styles.root, style]}>
      <Pressable
        accessibilityRole="link"
        hitSlop={6}
        onPress={() => open(ATTRIBUTION.coingecko.url)}
        style={styles.row}
      >
        <Ionicons color={colors.mint} name="analytics" size={14} />
        <Txt color={colors.textSecondary} variant="caption">
          {ATTRIBUTION.coingecko.label}
        </Txt>
        <Ionicons color={colors.textMuted} name="open-outline" size={12} />
      </Pressable>
      <Pressable
        accessibilityRole="link"
        hitSlop={6}
        onPress={() => open(ATTRIBUTION.geckoterminal.url)}
        style={styles.row}
      >
        <Ionicons color={colors.cyan} name="git-network" size={14} />
        <Txt color={colors.textSecondary} variant="caption">
          {ATTRIBUTION.geckoterminal.label}
        </Txt>
        <Ionicons color={colors.textMuted} name="open-outline" size={12} />
      </Pressable>
      {tier ? <Txt variant="caption">Source tier: {TIER_LABEL[tier]}</Txt> : null}
    </View>
  )
}

/**
 * Compact credit that sits right under the data it credits (the verdict card), so it is on the
 * first screen. Each source is its own link; the full block stays at the bottom of the screen.
 */
export function AttributionInline({ style }: { style?: StyleProp<ViewStyle> }) {
  return (
    <View style={[styles.inline, style]}>
      <Pressable
        accessibilityRole="link"
        hitSlop={6}
        onPress={() => open(ATTRIBUTION.coingecko.url)}
        style={styles.row}
      >
        <Ionicons color={colors.mint} name="analytics" size={12} />
        <Txt color={colors.textMuted} variant="caption">
          {ATTRIBUTION.coingecko.label}
        </Txt>
      </Pressable>
      <Pressable
        accessibilityRole="link"
        hitSlop={6}
        onPress={() => open(ATTRIBUTION.geckoterminal.url)}
        style={styles.row}
      >
        <Ionicons color={colors.cyan} name="git-network" size={12} />
        <Txt color={colors.textMuted} variant="caption">
          {ATTRIBUTION.geckoterminal.label}
        </Txt>
      </Pressable>
    </View>
  )
}

/** Variant for the foot of a screen or card: both credits, each its own link, centred. */
export function AttributionLine({ style }: { style?: StyleProp<ViewStyle> }) {
  return <AttributionInline style={[styles.line, style]} />
}

const styles = StyleSheet.create({
  root: {
    gap: 8,
    padding: space.md,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.bgElevated,
  },
  row: { flexDirection: 'row', alignItems: 'center', gap: 7 },
  inline: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'center',
    columnGap: space.md,
    rowGap: 4,
    paddingHorizontal: space.sm,
  },
  line: { paddingVertical: 6 },
})
