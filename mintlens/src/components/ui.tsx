import Ionicons from '@expo/vector-icons/Ionicons'
import { LinearGradient } from 'expo-linear-gradient'
import { useEffect, useState, type ComponentProps, type ReactNode } from 'react'
import {
  ActivityIndicator,
  Animated,
  Pressable,
  StyleSheet,
  Text,
  View,
  type DimensionValue,
  type StyleProp,
  type TextProps,
  type ViewStyle,
} from 'react-native'

import { haptic } from '@/lib/haptics'
import { alpha, colors, font, gradients, radius, space, type, type TypeVariant } from '@/lib/theme'

export type IconName = ComponentProps<typeof Ionicons>['name']

/* ------------------------------------------------------------------ text */

export function Txt({
  variant = 'body',
  color,
  style,
  ...rest
}: TextProps & { variant?: TypeVariant; color?: string }) {
  return <Text maxFontSizeMultiplier={1.25} {...rest} style={[type[variant], color ? { color } : null, style]} />
}

/* ------------------------------------------------------------------ card */

export function Card({
  children,
  onPress,
  padded = true,
  style,
  tone,
}: {
  children: ReactNode
  onPress?: () => void
  padded?: boolean
  style?: StyleProp<ViewStyle>
  /** Tints the border and background with a status colour. */
  tone?: string
}) {
  const body = [
    styles.card,
    padded && styles.cardPadded,
    tone ? { borderColor: alpha(tone, 0.35), backgroundColor: alpha(tone, 0.07) } : null,
    style,
  ]
  if (!onPress) return <View style={body}>{children}</View>
  return (
    <Pressable
      accessibilityRole="button"
      onPress={() => {
        haptic.tap()
        onPress()
      }}
      style={({ pressed }) => [...body, pressed && styles.pressed]}
    >
      {children}
    </Pressable>
  )
}

/* ---------------------------------------------------------------- button */

type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger'

export function Button({
  disabled,
  full,
  icon,
  label,
  loading,
  onPress,
  size = 'md',
  style,
  variant = 'primary',
}: {
  disabled?: boolean
  full?: boolean
  icon?: IconName
  label: string
  loading?: boolean
  onPress: () => void
  size?: 'sm' | 'md' | 'lg'
  style?: StyleProp<ViewStyle>
  variant?: ButtonVariant
}) {
  const height = size === 'lg' ? 54 : size === 'md' ? 46 : 36
  const inactive = disabled || loading
  const foreground =
    variant === 'primary'
      ? '#03130E'
      : variant === 'danger'
        ? colors.danger
        : variant === 'ghost'
          ? colors.mint
          : colors.text
  const fontSize = size === 'sm' ? 13 : size === 'lg' ? 16.5 : 15

  const content = (
    <View style={styles.buttonContent}>
      {loading ? (
        <ActivityIndicator color={foreground} size="small" />
      ) : icon ? (
        <Ionicons color={foreground} name={icon} size={size === 'sm' ? 15 : 18} />
      ) : null}
      <Text
        maxFontSizeMultiplier={1.2}
        numberOfLines={1}
        style={{ color: foreground, fontFamily: font.semibold, fontSize }}
      >
        {label}
      </Text>
    </View>
  )

  return (
    <Pressable
      // An explicit label, not accessibilityState.busy: on Android the "busy" description sticks after loading ends.
      accessibilityLabel={loading ? `${label}, in progress` : label}
      accessibilityRole="button"
      accessibilityState={{ disabled: Boolean(inactive) }}
      disabled={inactive}
      onPress={() => {
        haptic.light()
        onPress()
      }}
      style={({ pressed }) => [
        { height, borderRadius: size === 'sm' ? radius.sm : radius.md, overflow: 'hidden' },
        full ? { alignSelf: 'stretch' } : { alignSelf: 'flex-start' },
        inactive && { opacity: 0.45 },
        pressed && styles.pressed,
        style,
      ]}
    >
      {variant === 'primary' ? (
        <LinearGradient
          colors={gradients.brand}
          end={{ x: 1, y: 1 }}
          start={{ x: 0, y: 0 }}
          style={[styles.buttonFill, size === 'sm' && styles.buttonFillSm]}
        >
          {content}
        </LinearGradient>
      ) : (
        <View
          style={[
            styles.buttonFill,
            size === 'sm' && styles.buttonFillSm,
            variant === 'secondary' && styles.buttonSecondary,
            variant === 'danger' && styles.buttonDanger,
            variant === 'ghost' && styles.buttonGhost,
          ]}
        >
          {content}
        </View>
      )}
    </Pressable>
  )
}

export function IconButton({
  accessibilityLabel,
  background = colors.card,
  color = colors.text,
  icon,
  onPress,
  size = 40,
}: {
  accessibilityLabel: string
  background?: string
  color?: string
  icon: IconName
  onPress: () => void
  size?: number
}) {
  return (
    <Pressable
      accessibilityLabel={accessibilityLabel}
      accessibilityRole="button"
      hitSlop={8}
      onPress={() => {
        haptic.tap()
        onPress()
      }}
      style={({ pressed }) => [
        {
          width: size,
          height: size,
          borderRadius: size / 2,
          backgroundColor: background,
          alignItems: 'center',
          justifyContent: 'center',
          borderWidth: 1,
          borderColor: colors.border,
        },
        pressed && styles.pressed,
      ]}
    >
      <Ionicons color={color} name={icon} size={Math.round(size * 0.5)} />
    </Pressable>
  )
}

/* ------------------------------------------------------- chips and tags */

export function Chip({
  icon,
  label,
  onPress,
  selected,
  tone = colors.mint,
}: {
  icon?: IconName
  label: string
  onPress?: () => void
  selected?: boolean
  tone?: string
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected: Boolean(selected) }}
      disabled={!onPress}
      onPress={() => {
        haptic.tap()
        onPress?.()
      }}
      style={({ pressed }) => [
        styles.chip,
        selected && { backgroundColor: alpha(tone, 0.14), borderColor: alpha(tone, 0.55) },
        pressed && styles.pressed,
      ]}
    >
      {icon ? <Ionicons color={selected ? tone : colors.textSecondary} name={icon} size={14} /> : null}
      <Text maxFontSizeMultiplier={1.2} style={[styles.chipLabel, selected && { color: tone }]}>
        {label}
      </Text>
    </Pressable>
  )
}

/** Small, non-interactive label: a source, a status, a badge. */
export function Tag({ color = colors.textMuted, icon, label }: { color?: string; icon?: IconName; label: string }) {
  return (
    <View style={[styles.tag, { backgroundColor: alpha(color, 0.12), borderColor: alpha(color, 0.28) }]}>
      {icon ? <Ionicons color={color} name={icon} size={11} /> : null}
      <Text maxFontSizeMultiplier={1.15} numberOfLines={1} style={[styles.tagLabel, { color }]}>
        {label}
      </Text>
    </View>
  )
}

export function Segmented<T extends string>({
  onChange,
  options,
  value,
}: {
  onChange: (value: T) => void
  options: readonly { label: string; value: T }[]
  value: T
}) {
  return (
    <View style={styles.segmented}>
      {options.map((option) => {
        const active = option.value === value
        return (
          <Pressable
            accessibilityRole="tab"
            accessibilityState={{ selected: active }}
            key={option.value}
            onPress={() => {
              if (active) return
              haptic.tap()
              onChange(option.value)
            }}
            style={[styles.segment, active && styles.segmentActive]}
          >
            <Text maxFontSizeMultiplier={1.15} style={[styles.segmentLabel, active && styles.segmentLabelActive]}>
              {option.label}
            </Text>
          </Pressable>
        )
      })}
    </View>
  )
}

/* ------------------------------------------------------------- sections */

export function SectionHeader({ hint, right, title }: { hint?: string; right?: ReactNode; title: string }) {
  return (
    <View style={styles.sectionHeader}>
      <View style={{ flex: 1 }}>
        <Txt variant="h3">{title}</Txt>
        {hint ? (
          <Txt style={{ marginTop: 2 }} variant="caption">
            {hint}
          </Txt>
        ) : null}
      </View>
      {right}
    </View>
  )
}

export function Divider({ style }: { style?: StyleProp<ViewStyle> }) {
  return <View style={[styles.divider, style]} />
}

export function StatTile({ label, sub, tone, value }: { label: string; sub?: string; tone?: string; value: string }) {
  return (
    <View style={styles.statTile}>
      <Txt numberOfLines={1} variant="label">
        {label}
      </Txt>
      <Txt adjustsFontSizeToFit color={tone} numberOfLines={1} style={styles.statValue} variant="number">
        {value}
      </Txt>
      {sub ? (
        <Txt numberOfLines={1} variant="caption">
          {sub}
        </Txt>
      ) : null}
    </View>
  )
}

/* ------------------------------------------------------------ feedback */

export function Skeleton({
  height = 16,
  radius: r = radius.sm,
  style,
  width = '100%',
}: {
  height?: DimensionValue
  radius?: number
  style?: StyleProp<ViewStyle>
  width?: DimensionValue
}) {
  const [pulse] = useState(() => new Animated.Value(0.35))
  useEffect(() => {
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(pulse, { toValue: 0.8, duration: 700, useNativeDriver: true }),
        Animated.timing(pulse, { toValue: 0.35, duration: 700, useNativeDriver: true }),
      ]),
    )
    loop.start()
    return () => loop.stop()
  }, [pulse])
  return (
    <Animated.View
      style={[{ width, height, borderRadius: r, backgroundColor: colors.cardAlt, opacity: pulse }, style]}
    />
  )
}

export function StateView({
  actionIcon,
  actionLabel,
  icon,
  message,
  onAction,
  title,
  tone = colors.textMuted,
}: {
  actionIcon?: IconName
  actionLabel?: string
  icon: IconName
  message?: string
  onAction?: () => void
  title: string
  tone?: string
}) {
  return (
    <View style={styles.state}>
      <View style={[styles.stateIcon, { backgroundColor: alpha(tone, 0.12), borderColor: alpha(tone, 0.3) }]}>
        <Ionicons color={tone} name={icon} size={26} />
      </View>
      <Txt style={{ textAlign: 'center' }} variant="h3">
        {title}
      </Txt>
      {message ? (
        <Txt style={{ textAlign: 'center', maxWidth: 300 }} variant="small">
          {message}
        </Txt>
      ) : null}
      {actionLabel && onAction ? (
        <Button
          icon={actionIcon}
          label={actionLabel}
          onPress={onAction}
          size="sm"
          style={{ alignSelf: 'center', marginTop: space.xs }}
          variant="secondary"
        />
      ) : null}
    </View>
  )
}

/** Inline banner: stale data, restricted plan, wrong network. */
export function Notice({
  actionLabel,
  icon = 'information-circle',
  message,
  onAction,
  tone = colors.info,
}: {
  actionLabel?: string
  icon?: IconName
  message: string
  onAction?: () => void
  tone?: string
}) {
  return (
    <View style={[styles.notice, { backgroundColor: alpha(tone, 0.09), borderColor: alpha(tone, 0.3) }]}>
      <Ionicons color={tone} name={icon} size={17} style={{ marginTop: 1 }} />
      <Txt color={colors.textSecondary} style={{ flex: 1 }} variant="small">
        {message}
      </Txt>
      {actionLabel && onAction ? (
        <Pressable hitSlop={8} onPress={onAction}>
          <Txt color={tone} variant="smallStrong">
            {actionLabel}
          </Txt>
        </Pressable>
      ) : null}
    </View>
  )
}

const styles = StyleSheet.create({
  pressed: { opacity: 0.72 },
  card: { backgroundColor: colors.card, borderRadius: radius.lg, borderWidth: 1, borderColor: colors.border },
  cardPadded: { padding: space.lg },
  buttonContent: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8 },
  buttonFill: { flex: 1, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 20 },
  buttonFillSm: { paddingHorizontal: 14 },
  buttonSecondary: {
    backgroundColor: colors.cardAlt,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    borderRadius: radius.md,
  },
  buttonDanger: {
    backgroundColor: alpha(colors.danger, 0.12),
    borderWidth: 1,
    borderColor: alpha(colors.danger, 0.4),
    borderRadius: radius.md,
  },
  buttonGhost: { backgroundColor: 'transparent' },
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    height: 34,
    paddingHorizontal: 13,
    borderRadius: radius.pill,
    backgroundColor: colors.card,
    borderWidth: 1,
    borderColor: colors.border,
  },
  chipLabel: { color: colors.textSecondary, fontSize: 13, fontWeight: '600' },
  tag: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 7,
    height: 20,
    borderRadius: radius.xs,
    borderWidth: 1,
    alignSelf: 'flex-start',
  },
  tagLabel: { fontSize: 10.5, fontWeight: '700', letterSpacing: 0.3 },
  segmented: {
    flexDirection: 'row',
    backgroundColor: colors.card,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.border,
    padding: 3,
  },
  segment: { flex: 1, height: 32, borderRadius: radius.sm, alignItems: 'center', justifyContent: 'center' },
  segmentActive: { backgroundColor: colors.cardAlt, borderWidth: 1, borderColor: colors.borderStrong },
  segmentLabel: { color: colors.textMuted, fontSize: 13, fontFamily: font.semibold },
  segmentLabelActive: { color: colors.mint },
  sectionHeader: { flexDirection: 'row', alignItems: 'center', gap: space.md, marginBottom: space.md },
  divider: { height: 1, backgroundColor: colors.border },
  statTile: {
    flex: 1,
    minWidth: 0,
    backgroundColor: colors.card,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.border,
    paddingVertical: 12,
    paddingHorizontal: 12,
    gap: 4,
  },
  statValue: { fontSize: 17, lineHeight: 22 },
  state: { alignItems: 'center', gap: space.sm, paddingVertical: space.xxl, paddingHorizontal: space.lg },
  stateIcon: {
    width: 56,
    height: 56,
    borderRadius: 28,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    marginBottom: space.xs,
  },
  notice: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
    padding: 12,
    borderRadius: radius.md,
    borderWidth: 1,
  },
})
