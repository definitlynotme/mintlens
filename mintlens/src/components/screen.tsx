import { LinearGradient } from 'expo-linear-gradient'
import { useRouter } from 'expo-router'
import type { ReactNode } from 'react'
import { StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import { IconButton, Txt } from '@/components/ui'
import { alpha, colors, space } from '@/lib/theme'

/** Full-screen container: dark canvas, a faint brand glow at the top, safe-area padding. */
export function Screen({
  children,
  glow = colors.mint,
  style,
}: {
  children: ReactNode
  glow?: string | null
  style?: StyleProp<ViewStyle>
}) {
  const insets = useSafeAreaInsets()
  return (
    <View style={[styles.root, { paddingTop: insets.top }, style]}>
      {glow ? (
        <LinearGradient
          colors={[alpha(glow, 0.13), alpha(glow, 0.03), alpha(glow, 0)]}
          locations={[0, 0.55, 1]}
          pointerEvents="none"
          style={styles.glow}
        />
      ) : null}
      {children}
    </View>
  )
}

/** Header for pushed screens: back button, title, optional actions. */
export function ScreenHeader({
  onBack,
  right,
  subtitle,
  title,
}: {
  onBack?: () => void
  right?: ReactNode
  subtitle?: string
  title: string
}) {
  const router = useRouter()
  function back() {
    if (onBack) return onBack()
    if (router.canGoBack()) router.back()
    else router.replace('/')
  }
  return (
    <View style={styles.header}>
      <IconButton accessibilityLabel="Back" icon="chevron-back" onPress={back} />
      <View style={{ flex: 1, minWidth: 0 }}>
        <Txt numberOfLines={1} variant="h3">
          {title}
        </Txt>
        {subtitle ? (
          <Txt numberOfLines={1} variant="caption">
            {subtitle}
          </Txt>
        ) : null}
      </View>
      {right ? <View style={styles.headerRight}>{right}</View> : null}
    </View>
  )
}

/** Large title used at the top of each tab. */
export function TabHeader({ right, subtitle, title }: { right?: ReactNode; subtitle?: string; title: string }) {
  return (
    <View style={styles.tabHeader}>
      <View style={{ flex: 1, minWidth: 0 }}>
        <Txt variant="h1">{title}</Txt>
        {subtitle ? (
          <Txt style={{ marginTop: 2 }} variant="small">
            {subtitle}
          </Txt>
        ) : null}
      </View>
      {right ? <View style={styles.headerRight}>{right}</View> : null}
    </View>
  )
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.bg },
  glow: { position: 'absolute', top: 0, left: 0, right: 0, height: 320 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.md,
    paddingHorizontal: space.lg,
    paddingVertical: space.sm,
  },
  headerRight: { flexDirection: 'row', alignItems: 'center', gap: space.sm },
  tabHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.md,
    paddingHorizontal: space.lg,
    paddingTop: space.md,
    paddingBottom: space.md,
  },
})
