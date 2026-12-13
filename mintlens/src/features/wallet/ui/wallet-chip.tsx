import Ionicons from '@expo/vector-icons/Ionicons'
import { useRouter } from 'expo-router'
import { useState } from 'react'
import { ActivityIndicator, Pressable, StyleSheet } from 'react-native'

import { Txt } from '@/components/ui'
import { useSkrName } from '@/features/wallet/data-access/use-skr-name'
import { useWalletSession } from '@/features/wallet/data-access/use-wallet-session'
import { shortAddress } from '@/lib/format'
import { haptic } from '@/lib/haptics'
import { useNotify } from '@/lib/notify'
import { $seekerConnectFailure } from '@/features/wallet/data-access/seeker-connect'
import { alpha, colors, radius } from '@/lib/theme'

/** Header pill: connects through Mobile Wallet Adapter, or shows the connected wallet. */
export function WalletChip() {
  const router = useRouter()
  const session = useWalletSession()
  const skrName = useSkrName(session.address)
  const notify = useNotify()
  const [busy, setBusy] = useState(false)

  async function press() {
    haptic.tap()
    if (session.isConnected) {
      router.push('/me')
      return
    }
    setBusy(true)
    try {
      await session.connect()
      haptic.success()
    } catch (error) {
      notify.failure(error, 'Could not connect wallet')
      // Seeker Connect failed: the Me tab shows why, with the other way to connect first.
      if ($seekerConnectFailure.get() !== null) router.push('/me')
    } finally {
      setBusy(false)
    }
  }

  const connected = session.isConnected
  // A Seeker owner sees their .skr name here once it is known; the short address until then.
  const label = connected ? (skrName.data?.name ?? shortAddress(session.address, 4)) : 'Connect'
  return (
    <Pressable
      accessibilityLabel={connected ? `Open wallet ${label}` : 'Connect wallet'}
      accessibilityRole="button"
      // 38 dp tall: the slop makes the touch target 48 dp.
      hitSlop={5}
      onPress={press}
      style={({ pressed }) => [styles.chip, connected && styles.connected, pressed && { opacity: 0.7 }]}
    >
      {busy ? (
        <ActivityIndicator color={colors.mint} size="small" />
      ) : (
        <Ionicons
          color={connected ? colors.mint : colors.text}
          name={connected ? 'wallet' : 'wallet-outline'}
          size={16}
        />
      )}
      <Txt color={connected ? colors.mint : colors.text} numberOfLines={1} style={styles.label} variant="smallStrong">
        {label}
      </Txt>
    </Pressable>
  )
}

const styles = StyleSheet.create({
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    height: 38,
    paddingHorizontal: 13,
    borderRadius: radius.pill,
    backgroundColor: colors.card,
    borderWidth: 1,
    borderColor: colors.borderStrong,
  },
  connected: { backgroundColor: alpha(colors.mint, 0.1), borderColor: alpha(colors.mint, 0.45) },
  label: { maxWidth: 150 },
})
