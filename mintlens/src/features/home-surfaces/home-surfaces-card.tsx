import { StyleSheet, View } from 'react-native'

import { Button, Card, SectionHeader, Txt } from '@/components/ui'
import { addTile, canAddTile, canPinWidget, homeSurfacesAvailable, pinWidget } from '@/lib/home-surfaces'
import { useNotify } from '@/lib/notify'
import { space } from '@/lib/theme'

/**
 * Me tab: puts MintLens on the home screen. "Add widget" opens the launcher's own pin dialog and "Add tile" the
 * system's Quick Settings dialog (Android 13+). Where either is missing (some launchers, HyperOS among those not
 * tested), it says how to add it by hand instead of failing silently.
 */
export function HomeSurfacesCard() {
  const notify = useNotify()
  if (!homeSurfacesAvailable()) return null

  function widget() {
    if (canPinWidget() && pinWidget()) return
    notify.info(
      'Add it from your home screen',
      'Long-press an empty spot, open Widgets, then drag MintLens Watchdogs onto the screen.',
    )
  }

  async function tile() {
    const result = canAddTile() ? await addTile() : 'unsupported'
    if (result === 'added')
      notify.success('Tile added', 'Copy a token anywhere, pull down Quick Settings, tap X-Ray copied.')
    else if (result === 'already_added') notify.info('Already in Quick Settings', 'Look for X-Ray copied in the shade.')
    else if (result !== 'not_added')
      notify.info('Add it from Quick Settings', 'Pull down the shade, tap the pencil, then drag X-Ray copied in.')
  }

  return (
    <Card style={{ gap: space.md }}>
      <SectionHeader hint="Watchdogs at a glance, and one tap from anywhere" title="On your home screen" />
      <View style={styles.row}>
        <Button
          icon="grid-outline"
          label="Add widget"
          onPress={widget}
          size="sm"
          style={{ flex: 1 }}
          variant="secondary"
        />
        <Button
          icon="flash-outline"
          label="Add tile"
          onPress={() => void tile()}
          size="sm"
          style={{ flex: 1 }}
          variant="secondary"
        />
      </View>
      <Txt variant="caption">
        The widget shows up to three watched tokens with their verdict, score, liquidity and 24 h change from CoinGecko,
        and when that data was fetched. Long-press the MintLens icon for Paste, Scan and your last two X-Rays.
      </Txt>
    </Card>
  )
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', gap: space.sm },
})
