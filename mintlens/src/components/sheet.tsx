import { useEffect, useState, type ReactNode } from 'react'
import { Animated, KeyboardAvoidingView, Modal, Pressable, ScrollView, StyleSheet, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import { IconButton, Txt } from '@/components/ui'
import { colors, radius, space } from '@/lib/theme'

/** Bottom sheet for focused, thumb-reachable tasks: create a watchdog, confirm a stamp, share a verdict. */
export function Sheet({
  children,
  onClose,
  subtitle,
  title,
  visible,
}: {
  children: ReactNode
  onClose: () => void
  subtitle?: string
  title: string
  visible: boolean
}) {
  const insets = useSafeAreaInsets()
  const [slide] = useState(() => new Animated.Value(0))

  useEffect(() => {
    if (!visible) return
    slide.setValue(0)
    Animated.spring(slide, { toValue: 1, useNativeDriver: true, damping: 22, stiffness: 240, mass: 0.9 }).start()
  }, [slide, visible])

  return (
    <Modal
      animationType="fade"
      navigationBarTranslucent
      onRequestClose={onClose}
      statusBarTranslucent
      transparent
      visible={visible}
    >
      <KeyboardAvoidingView behavior="padding" style={styles.root}>
        <Pressable accessibilityLabel="Close" onPress={onClose} style={styles.backdrop} />
        <Animated.View
          style={[
            styles.sheet,
            { paddingBottom: Math.max(insets.bottom, space.lg) },
            { transform: [{ translateY: slide.interpolate({ inputRange: [0, 1], outputRange: [420, 0] }) }] },
          ]}
        >
          <View style={styles.grabber} />
          <View style={styles.header}>
            <View style={{ flex: 1, minWidth: 0 }}>
              <Txt variant="h2">{title}</Txt>
              {subtitle ? (
                <Txt style={{ marginTop: 2 }} variant="small">
                  {subtitle}
                </Txt>
              ) : null}
            </View>
            <IconButton
              accessibilityLabel="Close"
              background={colors.cardAlt}
              icon="close"
              onPress={onClose}
              size={36}
            />
          </View>
          <ScrollView
            bounces={false}
            contentContainerStyle={{ gap: space.md }}
            keyboardShouldPersistTaps="handled"
            // On a short screen the main button can sit below the fold: a scrollbar that stays visible says so.
            persistentScrollbar
          >
            {children}
          </ScrollView>
        </Animated.View>
      </KeyboardAvoidingView>
    </Modal>
  )
}

const styles = StyleSheet.create({
  root: { flex: 1, justifyContent: 'flex-end' },
  backdrop: { position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, backgroundColor: 'rgba(2, 5, 12, 0.72)' },
  sheet: {
    maxHeight: '88%',
    backgroundColor: colors.bgElevated,
    borderTopLeftRadius: radius.xl,
    borderTopRightRadius: radius.xl,
    borderWidth: 1,
    borderBottomWidth: 0,
    borderColor: colors.borderStrong,
    paddingHorizontal: space.lg,
    paddingTop: space.sm,
  },
  grabber: {
    alignSelf: 'center',
    width: 40,
    height: 4,
    borderRadius: 2,
    backgroundColor: colors.borderStrong,
    marginBottom: space.md,
  },
  header: { flexDirection: 'row', alignItems: 'flex-start', gap: space.md, marginBottom: space.lg },
})
