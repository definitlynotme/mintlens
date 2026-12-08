import Ionicons from '@expo/vector-icons/Ionicons'
import { useStore } from '@nanostores/react'
import { address as toAddress } from '@solana/kit'
import * as Clipboard from 'expo-clipboard'
import { LinearGradient } from 'expo-linear-gradient'
import * as Linking from 'expo-linking'
import { useRouter } from 'expo-router'
import { useState } from 'react'
import { Keyboard, Pressable, ScrollView, StyleSheet, TextInput, View } from 'react-native'

import { AttributionLine } from '@/components/attribution'
import { Screen, TabHeader } from '@/components/screen'
import { Button, Card, Divider, IconButton, Notice, SectionHeader, Skeleton, StatTile, Tag, Txt } from '@/components/ui'
import { VerdictBadge } from '@/components/verdict'
import { useAppCluster } from '@/features/cluster/data-access/cluster-provider'
import { useGetBalance } from '@/features/wallet/data-access/use-get-balance'
import { useGetPrimarySkrDomain } from '@/features/wallet/data-access/use-get-primary-skr-domain'
import { useHasSeekerGenesisToken } from '@/features/wallet/data-access/use-has-seeker-genesis-token'
import { useWalletSession } from '@/features/wallet/data-access/use-wallet-session'
import { useWalletAudit } from '@/lib/api/hooks'
import { APP_VERSION } from '@/lib/config'
import { extractFromText } from '@/lib/extract'
import { fmtAmount, fmtUsd, shortAddress, timeAgo } from '@/lib/format'
import { haptic } from '@/lib/haptics'
import { useTicker } from '@/lib/hooks'
import { useNotify } from '@/lib/notify'
import { $stamps } from '@/lib/storage'
import { alpha, colors, gradients, radius, space } from '@/lib/theme'

function Disconnected({ busy, onConnect }: { busy: boolean; onConnect: () => void }) {
  return (
    <Card style={{ gap: space.lg }}>
      <LinearGradient colors={gradients.brandWide} end={{ x: 1, y: 1 }} start={{ x: 0, y: 0 }} style={styles.bigIcon}>
        <Ionicons color="#03130E" name="wallet" size={30} />
      </LinearGradient>
      <View style={{ gap: 6 }}>
        <Txt style={{ textAlign: 'center' }} variant="h2">
          Connect your wallet
        </Txt>
        <Txt style={{ textAlign: 'center' }} variant="body">
          Audit what you hold, arm rug-watch alerts and stamp verdicts on-chain. MintLens never holds your keys.
        </Txt>
      </View>
      <Button
        full
        icon="wallet"
        label="Connect with Mobile Wallet Adapter"
        loading={busy}
        onPress={onConnect}
        size="lg"
      />
      <Txt style={{ textAlign: 'center' }} variant="caption">
        Works with Seed Vault Wallet on Seeker, Phantom, Solflare, Backpack and the Solana Fake Wallet for testing.
      </Txt>
    </Card>
  )
}

function Connected({ walletAddress }: { walletAddress: string }) {
  const router = useRouter()
  const session = useWalletSession()
  const notify = useNotify()
  const { cluster } = useAppCluster()
  const address = toAddress(walletAddress)
  const balance = useGetBalance(address)
  const genesis = useHasSeekerGenesisToken(address)
  const skrName = useGetPrimarySkrDomain(address)
  const audit = useWalletAudit(walletAddress)
  const [busy, setBusy] = useState<'signin' | 'disconnect' | null>(null)

  const sol = balance.data ? Number(balance.data.value) / 1e9 : null
  const network = cluster.id === 'solana:mainnet' ? 'Mainnet' : 'Devnet'

  async function copy() {
    await Clipboard.setStringAsync(walletAddress)
    notify.success('Address copied', shortAddress(walletAddress, 6))
  }

  async function signIn() {
    setBusy('signin')
    try {
      await session.signIn()
      notify.success('Signed in with Solana', 'Watchdogs are now tied to this wallet.')
    } catch (error) {
      notify.failure(error, 'Could not sign in')
    } finally {
      setBusy(null)
    }
  }

  async function disconnect() {
    setBusy('disconnect')
    try {
      await session.disconnect()
    } catch (error) {
      notify.failure(error)
    } finally {
      setBusy(null)
    }
  }

  return (
    <>
      <Card style={{ gap: space.md }}>
        <Pressable onPress={copy} style={styles.identity}>
          <LinearGradient
            colors={gradients.brandWide}
            end={{ x: 1, y: 1 }}
            start={{ x: 0, y: 0 }}
            style={styles.avatar}
          >
            <Ionicons color="#03130E" name="person" size={22} />
          </LinearGradient>
          <View style={{ flex: 1, minWidth: 0 }}>
            <Txt numberOfLines={1} variant="h2">
              {skrName.data ?? shortAddress(walletAddress, 5)}
            </Txt>
            <View style={styles.inline}>
              <Txt numberOfLines={1} variant="mono">
                {shortAddress(walletAddress, 8)}
              </Txt>
              <Ionicons color={colors.textMuted} name="copy-outline" size={13} />
            </View>
          </View>
        </Pressable>

        <View style={styles.wrap}>
          {genesis.data === true ? (
            <Tag color={colors.mint} icon="phone-portrait" label="Seeker Genesis verified" />
          ) : null}
          {skrName.data ? <Tag color={colors.violet} icon="at" label=".skr name" /> : null}
          <Tag color={colors.cyan} icon="git-branch" label={network} />
          <Tag
            color={session.isSignedIn ? colors.mint : colors.textMuted}
            icon={session.isSignedIn ? 'checkmark-circle' : 'ellipse-outline'}
            label={session.isSignedIn ? 'Signed in' : 'Not signed in'}
          />
        </View>

        <View style={styles.statRow}>
          <StatTile label="SOL" sub={network.toLowerCase()} value={sol === null ? '—' : fmtAmount(sol)} />
          <StatTile
            label="SKR"
            sub={audit.data && audit.data.skrBalance >= 100 ? 'perk active' : undefined}
            value={audit.data ? fmtAmount(audit.data.skrBalance) : '—'}
          />
          <StatTile label="Portfolio" sub="mainnet" value={audit.data ? fmtUsd(audit.data.totalValueUsd) : '—'} />
        </View>

        {/* Two full-width rows while signed out: "Sign in with Solana" does not fit half a card. */}
        <View style={session.isSignedIn ? styles.buttons : styles.buttonStack}>
          {!session.isSignedIn ? (
            <Button full icon="finger-print" label="Sign in with Solana" loading={busy === 'signin'} onPress={signIn} />
          ) : null}
          <Button
            full={!session.isSignedIn}
            icon="log-out-outline"
            label="Disconnect"
            loading={busy === 'disconnect'}
            onPress={disconnect}
            style={session.isSignedIn ? { flex: 1 } : undefined}
            variant="secondary"
          />
        </View>
      </Card>

      <Card>
        <SectionHeader hint="Checked on Solana mainnet" title="Seeker identity" />
        <View style={{ gap: 12 }}>
          <View style={styles.inline}>
            <Ionicons
              color={genesis.data ? colors.mint : colors.textMuted}
              name={genesis.data ? 'shield-checkmark' : 'shield-outline'}
              size={20}
            />
            <View style={{ flex: 1 }}>
              <Txt variant="bodyStrong">Seeker Genesis Token</Txt>
              <Txt variant="small">
                {genesis.isPending
                  ? 'Checking…'
                  : genesis.isError
                    ? 'Could not check right now.'
                    : genesis.data
                      ? 'Verified — this wallet belongs to a Seeker.'
                      : 'Not found in this wallet.'}
              </Txt>
            </View>
          </View>
          <View style={styles.inline}>
            <Ionicons color={skrName.data ? colors.violet : colors.textMuted} name="at" size={20} />
            <View style={{ flex: 1 }}>
              <Txt variant="bodyStrong">.skr name</Txt>
              <Txt variant="small">
                {skrName.isPending
                  ? 'Checking…'
                  : skrName.isError
                    ? 'Could not check right now.'
                    : (skrName.data ?? 'No primary .skr name set.')}
              </Txt>
            </View>
          </View>
        </View>
      </Card>

      <Card onPress={() => router.push({ pathname: '/wallet/[address]', params: { address: walletAddress } })}>
        <SectionHeader
          hint="Which of your tokens could you actually exit?"
          right={<Ionicons color={colors.mint} name="arrow-forward" size={20} />}
          title="Wallet audit"
        />
        {audit.isPending ? (
          <Skeleton height={54} />
        ) : audit.isError ? (
          <Txt color={colors.caution} variant="small">
            Could not audit this wallet right now. Tap to retry.
          </Txt>
        ) : (
          <View style={styles.statRow}>
            <StatTile label="Holdings" value={String(audit.data.holdingsCount)} />
            <StatTile
              label="Flagged"
              tone={audit.data.flaggedCount > 0 ? colors.danger : colors.safe}
              value={String(audit.data.flaggedCount)}
            />
            <StatTile
              label="At risk"
              tone={audit.data.flaggedValueUsd > 0 ? colors.danger : undefined}
              value={fmtUsd(audit.data.flaggedValueUsd)}
            />
          </View>
        )}
      </Card>
    </>
  )
}

export default function MeScreen() {
  const router = useRouter()
  const session = useWalletSession()
  const notify = useNotify()
  const stamps = useStore($stamps)
  const now = useTicker()
  const [connecting, setConnecting] = useState(false)
  const [lookup, setLookup] = useState('')

  async function connect() {
    setConnecting(true)
    try {
      await session.connect()
      haptic.success()
    } catch (error) {
      notify.failure(error, 'Could not connect wallet')
    } finally {
      setConnecting(false)
    }
  }

  function audit() {
    const found = extractFromText(lookup)
    const target = found.skrNames[0] ?? found.mints[0] ?? null
    if (!target) {
      notify.warning('Not a wallet', 'Enter a Solana address or a .skr name.')
      return
    }
    Keyboard.dismiss()
    setLookup('')
    router.push({ pathname: '/wallet/[address]', params: { address: target } })
  }

  return (
    <Screen>
      <TabHeader
        right={
          <IconButton accessibilityLabel="Settings" icon="settings-outline" onPress={() => router.push('/settings')} />
        }
        subtitle="Wallet, Seeker identity and on-chain receipts"
        title="Me"
      />
      <ScrollView
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        {session.address ? (
          <Connected key={session.address} walletAddress={session.address} />
        ) : (
          <Disconnected busy={connecting} onConnect={connect} />
        )}

        <Card>
          <SectionHeader hint="Any Solana address or .skr name — before you copy-trade it" title="Audit any wallet" />
          <View style={styles.lookup}>
            <TextInput
              autoCapitalize="none"
              autoCorrect={false}
              onChangeText={setLookup}
              onSubmitEditing={audit}
              placeholder="Address or name.skr"
              placeholderTextColor={colors.textMuted}
              returnKeyType="search"
              selectionColor={colors.mint}
              style={styles.input}
              value={lookup}
            />
            <Button icon="search" label="Audit" onPress={audit} size="sm" />
          </View>
        </Card>

        <Card>
          <SectionHeader hint="Verdicts you signed onto Solana as Memo transactions" title="On-chain stamps" />
          {stamps.length === 0 ? (
            <Txt variant="small">
              Nothing stamped yet. Open a token and tap Stamp to sign its verdict on-chain: a permanent receipt of what
              you knew before you bought.
            </Txt>
          ) : (
            stamps.slice(0, 10).map((stamp, index) => (
              <View key={stamp.signature}>
                {index > 0 ? <Divider /> : null}
                <Pressable
                  onPress={() => Linking.openURL(stamp.explorerUrl).catch(() => undefined)}
                  style={({ pressed }) => [styles.stamp, pressed && { opacity: 0.7 }]}
                >
                  <View style={styles.stampIcon}>
                    <Ionicons color={colors.mint} name="ribbon" size={17} />
                  </View>
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <View style={styles.inline}>
                      <Txt variant="bodyStrong">{stamp.symbol}</Txt>
                      <VerdictBadge score={stamp.score} size="sm" verdict={stamp.verdict} />
                    </View>
                    <Txt numberOfLines={1} variant="caption">
                      {stamp.cluster} · {shortAddress(stamp.signature, 6)} · {timeAgo(stamp.at, now)}
                    </Txt>
                  </View>
                  <Ionicons color={colors.textMuted} name="open-outline" size={16} />
                </Pressable>
              </View>
            ))
          )}
        </Card>

        <Notice
          icon="information-circle"
          message="MintLens screens for risk; it cannot promise a token is safe. Nothing here is financial advice."
          tone={colors.info}
        />
        <Txt color={colors.textFaint} style={{ textAlign: 'center' }} variant="caption">
          MintLens {APP_VERSION} · built on the Solana Mobile Expo template
        </Txt>
        <AttributionLine />
      </ScrollView>
    </Screen>
  )
}

const styles = StyleSheet.create({
  content: { paddingHorizontal: space.lg, paddingBottom: space.xxl, gap: space.lg },
  inline: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  wrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  bigIcon: {
    alignSelf: 'center',
    width: 64,
    height: 64,
    borderRadius: 32,
    alignItems: 'center',
    justifyContent: 'center',
  },
  identity: { flexDirection: 'row', alignItems: 'center', gap: space.md },
  avatar: { width: 48, height: 48, borderRadius: 24, alignItems: 'center', justifyContent: 'center' },
  statRow: { flexDirection: 'row', gap: 8 },
  buttons: { flexDirection: 'row', gap: 10 },
  buttonStack: { gap: 10 },
  lookup: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  input: {
    flex: 1,
    height: 44,
    paddingHorizontal: 12,
    borderRadius: radius.sm,
    backgroundColor: colors.bgElevated,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    color: colors.text,
    fontSize: 14.5,
  },
  stamp: { flexDirection: 'row', alignItems: 'center', gap: space.md, paddingVertical: 10 },
  stampIcon: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: alpha(colors.mint, 0.1),
    borderWidth: 1,
    borderColor: alpha(colors.mint, 0.3),
  },
})
