import Ionicons from '@expo/vector-icons/Ionicons'
import * as Clipboard from 'expo-clipboard'
import { CameraView, useCameraPermissions, type BarcodeScanningResult } from 'expo-camera'
import * as Linking from 'expo-linking'
import { useRouter } from 'expo-router'
import { useRef, useState } from 'react'
import { StyleSheet, View, useWindowDimensions } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import { Button, IconButton, Txt } from '@/components/ui'
import { destinationFor, type Destination } from '@/lib/extract'
import { haptic } from '@/lib/haptics'
import { alpha, colors, radius, space } from '@/lib/theme'

const DIM = 'rgba(2, 5, 12, 0.72)'

export default function ScanScreen() {
  const router = useRouter()
  const insets = useSafeAreaInsets()
  const { height, width } = useWindowDimensions()
  const [permission, requestPermission] = useCameraPermissions()
  const [torch, setTorch] = useState(false)
  const [hint, setHint] = useState<string | null>(null)
  const handled = useRef(false)
  const lastMiss = useRef(0)

  const frame = Math.min(width - 72, 290)
  const top = Math.max(insets.top + 120, (height - frame) / 2 - 40)

  function close() {
    if (router.canGoBack()) router.back()
    else router.replace('/')
  }

  function go(destination: Destination) {
    handled.current = true
    haptic.success()
    if (destination.kind === 'token') router.replace({ pathname: '/token/[mint]', params: { mint: destination.value } })
    else if (destination.kind === 'wallet')
      router.replace({ pathname: '/wallet/[address]', params: { address: destination.value } })
    else router.replace({ pathname: '/', params: { q: destination.value } })
  }

  function onScanned(result: BarcodeScanningResult) {
    if (handled.current) return
    const destination = destinationFor(result.data)
    if (destination) {
      go(destination)
      return
    }
    // Not something MintLens understands: say so once, then keep scanning.
    if (Date.now() - lastMiss.current > 2500) {
      lastMiss.current = Date.now()
      haptic.warning()
      setHint('No Solana token or wallet in this code. Try another one.')
    }
  }

  async function paste() {
    const destination = destinationFor(await Clipboard.getStringAsync().catch(() => ''))
    if (destination) go(destination)
    else setHint('Nothing scannable in the clipboard.')
  }

  const granted = permission?.granted === true

  return (
    <View style={styles.root}>
      {granted ? (
        <CameraView
          barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
          enableTorch={torch}
          facing="back"
          onBarcodeScanned={onScanned}
          style={StyleSheet.absoluteFill}
        />
      ) : null}

      {granted ? (
        <View pointerEvents="none" style={StyleSheet.absoluteFill}>
          <View style={{ height: top, backgroundColor: DIM }} />
          <View style={{ flexDirection: 'row', height: frame }}>
            <View style={{ flex: 1, backgroundColor: DIM }} />
            <View style={{ width: frame, height: frame }}>
              <View style={[styles.corner, styles.topLeft]} />
              <View style={[styles.corner, styles.topRight]} />
              <View style={[styles.corner, styles.bottomLeft]} />
              <View style={[styles.corner, styles.bottomRight]} />
            </View>
            <View style={{ flex: 1, backgroundColor: DIM }} />
          </View>
          <View style={{ flex: 1, backgroundColor: DIM }} />
        </View>
      ) : null}

      <View style={[styles.header, { paddingTop: insets.top + space.sm }]}>
        <IconButton
          accessibilityLabel="Close scanner"
          background={alpha(colors.bg, 0.6)}
          icon="close"
          onPress={close}
        />
        <View style={{ flex: 1 }}>
          <Txt variant="h3">Scan to X-Ray</Txt>
          <Txt variant="caption">Token QR · Solana Pay · any link with a token address</Txt>
        </View>
        {granted ? (
          <IconButton
            accessibilityLabel="Toggle flashlight"
            background={alpha(colors.bg, 0.6)}
            color={torch ? colors.mint : colors.text}
            icon={torch ? 'flash' : 'flash-outline'}
            onPress={() => setTorch((value) => !value)}
          />
        ) : null}
      </View>

      {granted ? (
        <View style={[styles.footer, { paddingBottom: insets.bottom + space.lg }]}>
          <Txt color={hint ? colors.caution : colors.textSecondary} style={{ textAlign: 'center' }} variant="small">
            {hint ?? 'Point at a QR code. The verdict opens the moment it is read.'}
          </Txt>
          <Button
            icon="clipboard-outline"
            label="Paste from clipboard instead"
            onPress={paste}
            style={{ alignSelf: 'center' }}
            variant="secondary"
          />
        </View>
      ) : (
        <View style={styles.permission}>
          <View style={styles.permissionIcon}>
            <Ionicons color={colors.mint} name="camera" size={30} />
          </View>
          <Txt style={{ textAlign: 'center' }} variant="h2">
            Camera access
          </Txt>
          <Txt style={{ textAlign: 'center' }} variant="body">
            MintLens uses the camera only to read QR codes. Nothing is recorded or uploaded.
          </Txt>
          {permission && !permission.granted && !permission.canAskAgain ? (
            <Button
              full
              icon="settings-outline"
              label="Open settings"
              onPress={() => Linking.openSettings().catch(() => undefined)}
              size="lg"
            />
          ) : (
            <Button
              full
              icon="camera"
              label="Allow camera"
              loading={permission === null}
              onPress={() => void requestPermission()}
              size="lg"
            />
          )}
          <Button
            full
            icon="clipboard-outline"
            label="Paste from clipboard instead"
            onPress={paste}
            variant="secondary"
          />
          {hint ? (
            <Txt color={colors.caution} style={{ textAlign: 'center' }} variant="small">
              {hint}
            </Txt>
          ) : null}
        </View>
      )}
    </View>
  )
}

const CORNER = 30
const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.black },
  header: { flexDirection: 'row', alignItems: 'center', gap: space.md, paddingHorizontal: space.lg },
  footer: { position: 'absolute', left: 0, right: 0, bottom: 0, paddingHorizontal: space.xl, gap: space.md },
  corner: { position: 'absolute', width: CORNER, height: CORNER, borderColor: colors.mint },
  topLeft: { top: 0, left: 0, borderTopWidth: 4, borderLeftWidth: 4, borderTopLeftRadius: radius.md },
  topRight: { top: 0, right: 0, borderTopWidth: 4, borderRightWidth: 4, borderTopRightRadius: radius.md },
  bottomLeft: { bottom: 0, left: 0, borderBottomWidth: 4, borderLeftWidth: 4, borderBottomLeftRadius: radius.md },
  bottomRight: { bottom: 0, right: 0, borderBottomWidth: 4, borderRightWidth: 4, borderBottomRightRadius: radius.md },
  permission: {
    flex: 1,
    justifyContent: 'center',
    paddingHorizontal: space.xl,
    gap: space.md,
    backgroundColor: colors.bg,
  },
  permissionIcon: {
    alignSelf: 'center',
    width: 64,
    height: 64,
    borderRadius: 32,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: alpha(colors.mint, 0.1),
    borderWidth: 1,
    borderColor: alpha(colors.mint, 0.35),
  },
})
