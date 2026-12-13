import { IconButton } from '@/components/ui'
import { haptic } from '@/lib/haptics'
import { canPinToken, pinToken } from '@/lib/home-surfaces'
import { useNotify } from '@/lib/notify'

/**
 * X-Ray header: pins a home-screen icon for this token. The icon carries the ticker letters only, never a verdict,
 * because an icon cannot update; tapping it always opens a fresh X-Ray. Hidden where the launcher cannot pin.
 */
export function PinTokenButton({ mint, symbol }: { mint: string; symbol: string }) {
  const notify = useNotify()
  if (!canPinToken()) return null
  return (
    <IconButton
      accessibilityLabel={`Pin ${symbol} to the home screen`}
      icon="add-circle-outline"
      onPress={() => {
        haptic.tap()
        if (!pinToken(mint, symbol)) notify.info('Could not pin', 'This launcher does not accept pinned shortcuts.')
      }}
    />
  )
}
