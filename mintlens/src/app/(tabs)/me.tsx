import Ionicons from '@expo/vector-icons/Ionicons'
import { useStore } from '@nanostores/react'
import { SeekerConnectButton } from '@solana-mobile/seeker-connect-react-native'
import { address as toAddress } from '@solana/kit'
import { useQueryClient } from '@tanstack/react-query'
import * as Clipboard from 'expo-clipboard'
import { LinearGradient } from 'expo-linear-gradient'
import * as Linking from 'expo-linking'
import { useFocusEffect, useRouter } from 'expo-router'
import { useCallback, useState } from 'react'
import { Keyboard, KeyboardAvoidingView, Pressable, ScrollView, StyleSheet, TextInput, View } from 'react-native'

import { AttributionLine } from '@/components/attribution'
import { Screen, TabHeader } from '@/components/screen'
import { Button, Card, Divider, IconButton, Notice, SectionHeader, Skeleton, StatTile, Tag, Txt } from '@/components/ui'
import { VerdictBadge } from '@/components/verdict'
import { useAppCluster } from '@/features/cluster/data-access/cluster-provider'
import { useGetBalance } from '@/features/wallet/data-access/use-get-balance'
import { useHasSeekerGenesisToken } from '@/features/wallet/data-access/use-has-seeker-genesis-token'
import { useSkrName } from '@/features/wallet/data-access/use-skr-name'
import { HomeSurfacesCard } from '@/features/home-surfaces/home-surfaces-card'
import { $seekerConnectFailure, type ConnectPath } from '@/features/wallet/data-access/seeker-connect'
import { useWalletSession } from '@/features/wallet/data-access/use-wallet-session'
import { useWalletAudit } from '@/lib/api/hooks'
import { APP_VERSION } from '@/lib/config'
import { describeError, isUserCancel } from '@/lib/errors'
import { extractFromText } from '@/lib/extract'
import { fmtAmount, fmtUsd, shortAddress, timeAgo } from '@/lib/format'
import { haptic } from '@/lib/haptics'
import { useScreenFocused, useTicker } from '@/lib/hooks'
import { useNotify } from '@/lib/notify'
import { $stamps } from '@/lib/storage'
import { alpha, colors, gradients, radius, space } from '@/lib/theme'

/**
 * Whether the native "Connect with Seeker" button may be mounted now. It is a Compose view, and Android throws (killing
 * the app) when one is first measured while its screen is detached from the window, as a hidden tab or a screen under
 * Settings is. So it mounts only on the focused screen, a moment after focus, and unmounts on blur.
 */
function useNativeButtonReady(wanted: boolean): boolean {
  const [ready, setReady] = useState(false)
  useFocusEffect(
    useCallback(() => {
      if (!wanted) return undefined
      const timer = setTimeout(() => setReady(true), 300)
      return () => {
        clearTimeout(timer)
        setReady(false)
      }
    }, [wanted]),
  )
  return wanted && ready
}

function Disconnected({
  busy,
  onConnect,
  seeker,
  seekerFailure,
}: {
  busy: ConnectPath | null
  onConnect: (via: ConnectPath) => void
  /** Seeker Connect is offered first: a certified Seeker wallet, or the developer switch. */
  seeker: boolean
  /** Why the last Seeker Connect connection failed (not a cancel); Mobile Wallet Adapter is then offered first. */
  seekerFailure: unknown
}) {
  const showSeekerButton = useNativeButtonReady(seeker)
  const failed = seeker && seekerFailure !== null
  const problem = failed ? describeError(seekerFailure) : null
  const mwaButton = (
    <Button
      disabled={busy !== null && busy !== 'mwa'}
      full
      icon="wallet"
      label={seeker ? 'Use another wallet' : 'Connect wallet'}
      loading={busy === 'mwa'}
      onPress={() => onConnect('mwa')}
      size="lg"
      variant={seeker && !failed ? 'ghost' : 'primary'}
    />
  )
  const seekerButton = showSeekerButton ? (
    // Seeker Connect's own button, drawn natively: it needs an explicit size.
    <SeekerConnectButton
      enabled={busy === null}
      onPress={() => onConnect('seeker')}
      style={{ alignSelf: 'stretch', height: 56 }}
      theme="dark"
      variant="connect"
    />
  ) : (
    <Button
      disabled={busy !== null && busy !== 'seeker'}
      full
      icon="wallet"
      label="Connect with Seeker"
      loading={busy === 'seeker'}
      onPress={() => onConnect('seeker')}
      size="lg"
      variant={failed ? 'secondary' : 'primary'}
    />
  )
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
      {problem ? (
        <Notice
          icon="alert-circle"
          message={`${problem.title}. ${/another wallet/i.test(problem.message) ? problem.message : `${problem.message} You can use another wallet instead.`}`}
          tone={colors.caution}
        />
      ) : null}
      {!seeker ? (
        mwaButton
      ) : failed ? (
        // After a Seeker Connect failure, the other wallet path is one tap away, first.
        <View style={{ alignSelf: 'stretch', gap: space.md }}>
          {mwaButton}
          {seekerButton}
        </View>
      ) : (
        <View style={{ alignSelf: 'stretch', gap: space.sm }}>
          {seekerButton}
          {mwaButton}
        </View>
      )}
      <Txt style={{ textAlign: 'center' }} variant="caption">
        {seeker
          ? 'Connect with Seeker uses the wallet built into your Seeker. "Use another wallet" connects through Mobile Wallet Adapter to any wallet on your phone. Signing then stays with the wallet you chose until you disconnect.'
          : 'Connect with Mobile Wallet Adapter. Tested with Phantom and Solana Fake Wallet. See the wallet matrix for versions and known warnings.'}
      </Txt>
    </Card>
  )
}

/** Reads on this tab worth asking for again when the user comes back to it after they failed. */
const RETRY_ON_FOCUS = new Set(['get-balance', 'has-seeker-genesis-token', 'skr-name', 'wallet-audit'])

function Connected({ walletAddress }: { walletAddress: string }) {
  const router = useRouter()
  const session = useWalletSession()
  const notify = useNotify()
  const queryClient = useQueryClient()
  const { cluster } = useAppCluster()
  const address = toAddress(walletAddress)
  const balance = useGetBalance(address)
  const genesis = useHasSeekerGenesisToken(address)
  const skrName = useSkrName(walletAddress)
  const audit = useWalletAudit(walletAddress)
  const [busy, setBusy] = useState<'signin' | 'disconnect' | null>(null)

  // Each read already backs off and retries on its own; coming back to the tab asks once more.
  useFocusEffect(
    useCallback(() => {
      void queryClient.refetchQueries({
        type: 'active',
        predicate: (query) => query.state.status === 'error' && RETRY_ON_FOCUS.has(String(query.queryKey[0])),
      })
    }, [queryClient]),
  )

  const sol = balance.data ? Number(balance.data.value) / 1e9 : null
  const network = cluster.id === 'solana:mainnet' ? 'Mainnet' : 'Devnet'
  // "Loading", "failed" and "zero" each look different: a skeleton, "tap to retry", and "0".
  const solLoading = sol === null && (balance.isPending || balance.isFetching)
  const solFailed = sol === null && balance.isError && !balance.isFetching
  const auditLoading = !audit.data && (audit.isPending || audit.isFetching)
  const auditFailed = !audit.data && audit.isError && !audit.isFetching
  const genesisChecking = genesis.data === undefined && (genesis.isPending || genesis.isFetching)
  const genesisFailed = genesis.data === undefined && genesis.isError && !genesis.isFetching
  const skrChecking = skrName.data === undefined && (skrName.isPending || skrName.isFetching)
  const skrFailed = skrName.data === undefined && skrName.isError && !skrName.isFetching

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
              {skrName.data?.name ?? shortAddress(walletAddress, 5)}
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
          {session.seekerConnect.active ? <Tag color={colors.mint} icon="link" label="Seeker Connect" /> : null}
          <Tag
            color={session.isSignedIn ? colors.mint : colors.textMuted}
            icon={session.isSignedIn ? 'checkmark-circle' : 'ellipse-outline'}
            label={session.isSignedIn ? 'Signed in' : 'Not signed in'}
          />
        </View>

        <View style={styles.statRow}>
          <StatTile
            label="SOL"
            loading={solLoading}
            onPress={solFailed ? () => void balance.refetch() : undefined}
            sub={solFailed ? 'tap to retry' : network.toLowerCase()}
            value={sol === null ? '—' : fmtAmount(sol)}
          />
          <StatTile
            label="SKR"
            loading={auditLoading}
            onPress={auditFailed ? () => void audit.refetch() : undefined}
            sub={auditFailed ? 'tap to retry' : audit.data && audit.data.skrBalance >= 100 ? 'perk active' : undefined}
            value={audit.data ? fmtAmount(audit.data.skrBalance) : '—'}
          />
          <StatTile
            label="Portfolio"
            loading={auditLoading}
            onPress={auditFailed ? () => void audit.refetch() : undefined}
            sub={auditFailed ? 'tap to retry' : 'mainnet'}
            value={audit.data ? fmtUsd(audit.data.totalValueUsd) : '—'}
          />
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
          <Pressable
            accessibilityRole={genesisFailed ? 'button' : undefined}
            disabled={!genesisFailed}
            onPress={() => void genesis.refetch()}
            style={({ pressed }) => [styles.inline, pressed && { opacity: 0.7 }]}
          >
            <Ionicons
              color={genesis.data ? colors.mint : colors.textMuted}
              name={genesis.data ? 'shield-checkmark' : 'shield-outline'}
              size={20}
            />
            <View style={{ flex: 1 }}>
              <Txt variant="bodyStrong">Seeker Genesis Token</Txt>
              <Txt variant="small">
                {genesisChecking
                  ? 'Checking…'
                  : genesisFailed
                    ? 'Could not check right now. Tap to retry.'
                    : genesis.data
                      ? 'Verified — this wallet belongs to a Seeker.'
                      : 'Not found in this wallet.'}
              </Txt>
            </View>
          </Pressable>
          <Pressable
            accessibilityRole={skrFailed ? 'button' : undefined}
            disabled={!skrFailed}
            onPress={() => void skrName.refetch()}
            style={({ pressed }) => [styles.inline, pressed && { opacity: 0.7 }]}
          >
            <Ionicons color={skrName.data ? colors.violet : colors.textMuted} name="at" size={20} />
            <View style={{ flex: 1 }}>
              <Txt variant="bodyStrong">.skr name</Txt>
              <Txt variant="small">
                {skrChecking
                  ? 'Checking…'
                  : skrFailed
                    ? 'Could not check right now. Tap to retry.'
                    : skrName.data
                      ? `${skrName.data.name}${skrName.data.others > 0 ? ` · +${skrName.data.others} more` : ''}`
                      : 'No .skr name found for this wallet.'}
              </Txt>
            </View>
          </Pressable>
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
        ) : !audit.data ? (
          // Its own button, so "retry" retries here instead of opening the audit page.
          <Pressable
            accessibilityRole="button"
            disabled={audit.isFetching}
            onPress={() => void audit.refetch()}
            style={({ pressed }) => [pressed && { opacity: 0.7 }]}
          >
            <Txt color={colors.caution} variant="small">
              {audit.isFetching ? 'Trying again…' : 'Could not audit this wallet right now. Tap here to retry.'}
            </Txt>
          </Pressable>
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
  const focused = useScreenFocused()
  const now = useTicker(30_000, focused)
  const [connecting, setConnecting] = useState<ConnectPath | null>(null)
  const seekerFailure = useStore($seekerConnectFailure)
  const [lookup, setLookup] = useState('')
  // A connected wallet sees the stamps it signed. Stamps saved before the signer was recorded show
  // for every wallet; with no wallet connected, every stamp shows with its signer.
  const shownStamps = session.address
    ? stamps.filter((stamp) => !stamp.wallet || stamp.wallet === session.address)
    : stamps

  async function connect(via: ConnectPath) {
    setConnecting(via)
    try {
      await session.connect(via)
      haptic.success()
    } catch (error) {
      // A Seeker Connect failure is shown on the card, beside the other way to connect.
      if (via === 'mwa' || isUserCancel(error)) notify.failure(error, 'Could not connect wallet')
      else haptic.error()
    } finally {
      setConnecting(null)
    }
  }

  function audit() {
    const found = extractFromText(lookup)
    // A wallet page link (Solscan account, Birdeye profile…) names the wallet itself.
    const target =
      found.skrNames[0] ?? (found.lead?.kind === 'wallet' ? found.lead.address : null) ?? found.mints[0] ?? null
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
      {/* "Audit any wallet" sits mid-page: keep it above the keyboard. */}
      <KeyboardAvoidingView behavior="padding" style={{ flex: 1 }}>
        <ScrollView
          contentContainerStyle={styles.content}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
        >
          {session.address ? (
            <Connected key={session.address} walletAddress={session.address} />
          ) : (
            <Disconnected
              busy={connecting}
              onConnect={(via) => void connect(via)}
              seeker={session.seekerConnect.preferred}
              seekerFailure={seekerFailure}
            />
          )}

          <HomeSurfacesCard />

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
            <SectionHeader
              hint={
                session.address
                  ? 'Verdicts this wallet signed onto Solana as Memo transactions'
                  : 'Verdicts you signed onto Solana as Memo transactions'
              }
              title="On-chain stamps"
            />
            {shownStamps.length === 0 ? (
              <Txt variant="small">
                {stamps.length > 0
                  ? 'Nothing stamped with this wallet yet. Stamps your other wallets signed show when you connect them.'
                  : 'Nothing stamped yet. Open a token and tap Stamp to sign its verdict on-chain: a permanent receipt of what you knew before you bought.'}
              </Txt>
            ) : (
              shownStamps.slice(0, 10).map((stamp, index) => (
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
                        {!session.address && stamp.wallet ? ` · by ${shortAddress(stamp.wallet, 4)}` : ''}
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
          <Txt style={{ textAlign: 'center' }} variant="caption">
            MintLens {APP_VERSION}
          </Txt>
          <AttributionLine />
        </ScrollView>
      </KeyboardAvoidingView>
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
