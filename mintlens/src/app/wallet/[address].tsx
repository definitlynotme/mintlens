import Ionicons from '@expo/vector-icons/Ionicons'
import { resolveSkrDomain } from '@solana-mobile/skr-domain'
import { address as toAddress } from '@solana/kit'
import { useQuery } from '@tanstack/react-query'
import * as Clipboard from 'expo-clipboard'
import { useLocalSearchParams, useRouter } from 'expo-router'
import { useState } from 'react'
import { Pressable, RefreshControl, ScrollView, StyleSheet, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import { Attribution } from '@/components/attribution'
import { ShareBar } from '@/components/charts'
import { Screen, ScreenHeader } from '@/components/screen'
import { isSourceGap, SourceNotice } from '@/components/source-notice'
import { TokenAvatar } from '@/components/token-avatar'
import {
  Card,
  Divider,
  IconButton,
  Notice,
  SectionHeader,
  Skeleton,
  StatTile,
  StateView,
  Tag,
  Txt,
} from '@/components/ui'
import { useMainnetRpc } from '@/features/wallet/data-access/mainnet-rpc'
import { useHasSeekerGenesisToken } from '@/features/wallet/data-access/use-has-seeker-genesis-token'
import { useSkrName } from '@/features/wallet/data-access/use-skr-name'
import type { HoldingFlag, SourceState, WalletHolding } from '@/lib/api/contract'
import { useWalletAudit } from '@/lib/api/hooks'
import { describeError } from '@/lib/errors'
import { isMintLike } from '@/lib/extract'
import { fmtAmount, fmtPct, fmtShare, fmtUsd, shortAddress } from '@/lib/format'
import { haptic } from '@/lib/haptics'
import { useNotify } from '@/lib/notify'
import { changeColor, colors, space } from '@/lib/theme'

const FLAG_VIEW: Record<Exclude<HoldingFlag, 'ok'>, { color: string; label: string }> = {
  illiquid: { label: 'Illiquid', color: colors.danger },
  hard_to_exit: { label: 'Hard to exit', color: colors.danger },
  dumping: { label: 'Dumping', color: colors.caution },
  unpriced: { label: 'No price', color: colors.textMuted },
}

function HoldingRow({ holding, onPress }: { holding: WalletHolding; onPress: () => void }) {
  const flags = holding.flags.filter((flag): flag is Exclude<HoldingFlag, 'ok'> => flag !== 'ok')
  return (
    <Pressable
      disabled={holding.isNative}
      onPress={() => {
        haptic.tap()
        onPress()
      }}
      style={({ pressed }) => [styles.holding, pressed && { opacity: 0.7 }]}
    >
      <TokenAvatar size={40} symbol={holding.symbol} uri={holding.imageUrl} />
      <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
        <Txt numberOfLines={1} variant="bodyStrong">
          {holding.symbol}
        </Txt>
        <Txt numberOfLines={1} variant="caption">
          {fmtAmount(holding.balance)}{' '}
          {holding.liquidityUsd !== null ? `· liquidity ${fmtUsd(holding.liquidityUsd)}` : ''}
        </Txt>
        {flags.length > 0 ? (
          <View style={styles.flags}>
            {flags.map((flag) => (
              <Tag color={FLAG_VIEW[flag].color} key={flag} label={FLAG_VIEW[flag].label} />
            ))}
            {holding.exitSharePct !== null && holding.exitSharePct >= 1 ? (
              <Tag color={colors.textSecondary} label={`${fmtShare(holding.exitSharePct, 0)} of pool`} />
            ) : null}
          </View>
        ) : null}
      </View>
      <View style={{ alignItems: 'flex-end', gap: 2 }}>
        <Txt variant="number">{fmtUsd(holding.valueUsd)}</Txt>
        <Txt color={changeColor(holding.change24hPct)} variant="caption">
          {fmtPct(holding.change24hPct)}
        </Txt>
      </View>
    </Pressable>
  )
}

/** Why the holdings came from Solana RPC rather than CoinGecko's wallet data. */
function fallbackNote(state: SourceState | undefined): string {
  const base = 'Balances are read from Solana and priced by CoinGecko'
  if (state === 'plan_restricted') return `${base}: CoinGecko's wallet data needs the Analyst plan on the MintLens API.`
  if (state === 'rate_limited' || state === 'unavailable')
    return `${base}, because CoinGecko's wallet data did not answer this time.`
  return `${base}.`
}

function Audit({ displayName, walletAddress }: { displayName: string | null; walletAddress: string }) {
  const router = useRouter()
  const insets = useSafeAreaInsets()
  const notify = useNotify()
  const audit = useWalletAudit(walletAddress)
  const address = toAddress(walletAddress)
  const genesis = useHasSeekerGenesisToken(address)
  // Opened from a typed .skr name, the name is already known: skip the slower lookup.
  const skrName = useSkrName(displayName ? null : walletAddress)
  const [refreshing, setRefreshing] = useState(false)
  const [showAll, setShowAll] = useState(false)
  const data = audit.data
  // The name the user typed wins; otherwise the wallet's own .skr name, primary or held.
  const name = displayName ?? skrName.data?.name ?? null

  async function refresh() {
    setRefreshing(true)
    try {
      await audit.refetch()
    } finally {
      setRefreshing(false)
    }
  }

  async function copy() {
    await Clipboard.setStringAsync(walletAddress)
    notify.success('Address copied', shortAddress(walletAddress, 6))
  }

  // Match the section header ("Flagged first"): put holdings with active exit/dump flags at the top,
  // preserving USD value descending within each group.
  const sortedHoldings = data
    ? [...data.holdings].sort((a, b) => {
        const rank = (holding: WalletHolding) => {
          if (holding.flags.includes('illiquid') || holding.flags.includes('hard_to_exit')) return 0
          if (holding.flags.includes('dumping')) return 1
          if (holding.flags.includes('unpriced')) return 3
          return 2
        }
        return rank(a) - rank(b) || (b.valueUsd ?? -1) - (a.valueUsd ?? -1)
      })
    : []
  const holdings = showAll ? sortedHoldings : sortedHoldings.slice(0, 12)
  const safeValue = data ? Math.max(0, data.totalValueUsd - data.flaggedValueUsd) : 0
  // The tokens where this wallet locked in the most profit or loss, whichever way it went.
  const biggestPnl = (data?.pnl?.tokens ?? [])
    .filter((token) => token.realizedPnlUsd !== null)
    .sort((a, b) => Math.abs(b.realizedPnlUsd ?? 0) - Math.abs(a.realizedPnlUsd ?? 0))
    .slice(0, 5)
  // A record CoinGecko answered with but that holds nothing: one line, not three tiles of zeros that read as
  // "this wallet never traded".
  const pnl = data?.pnl ?? null
  const noRecord =
    pnl !== null && pnl.tokens.length === 0 && !pnl.tokensTraded && !pnl.realizedUsd && !pnl.unrealizedUsd

  return (
    <>
      <ScreenHeader
        right={<IconButton accessibilityLabel="Copy address" icon="copy-outline" onPress={copy} />}
        subtitle={shortAddress(walletAddress, 8)}
        title={name ?? 'Wallet audit'}
      />
      <ScrollView
        // Keeps the end of the page clear of the system navigation bar.
        contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + space.xxl }]}
        refreshControl={
          <RefreshControl
            colors={[colors.mint]}
            onRefresh={refresh}
            progressBackgroundColor={colors.card}
            refreshing={refreshing}
            tintColor={colors.mint}
          />
        }
        showsVerticalScrollIndicator={false}
      >
        {audit.isPending ? (
          <>
            <Skeleton height={150} radius={18} />
            <Skeleton height={260} radius={18} />
          </>
        ) : audit.isError && !data ? (
          <StateView
            actionIcon="refresh"
            actionLabel="Try again"
            icon="cloud-offline"
            message={describeError(audit.error).message}
            onAction={() => void audit.refetch()}
            title="Could not audit this wallet"
            tone={colors.caution}
          />
        ) : data ? (
          <>
            <Card style={{ gap: space.md }}>
              <View>
                <Txt variant="label">Portfolio on Solana mainnet</Txt>
                <Txt style={{ marginTop: 2 }} variant="display">
                  {fmtUsd(data.totalValueUsd)}
                </Txt>
              </View>
              <View style={styles.tags}>
                {genesis.data === true ? (
                  <Tag color={colors.mint} icon="phone-portrait" label="Seeker Genesis verified" />
                ) : null}
                {name ? <Tag color={colors.violet} icon="at" label={name} /> : null}
                {data.skrBalance > 0 ? (
                  <Tag color={colors.cyan} icon="star" label={`${fmtAmount(data.skrBalance)} SKR`} />
                ) : null}
              </View>
              {data.totalValueUsd > 0 ? (
                <View style={{ gap: 8 }}>
                  <ShareBar
                    height={12}
                    parts={[
                      { color: colors.safe, value: safeValue },
                      { color: colors.danger, value: data.flaggedValueUsd },
                    ]}
                  />
                  <Txt variant="small">
                    {data.flaggedValueUsd > 0
                      ? `${fmtUsd(data.flaggedValueUsd)} (${fmtShare((data.flaggedValueUsd / data.totalValueUsd) * 100, 0)}) sits in tokens that would be hard to sell.`
                      : 'Nothing in this wallet looks hard to exit right now.'}
                  </Txt>
                </View>
              ) : null}
              <View style={styles.statRow}>
                <StatTile label="Holdings" value={String(data.holdingsCount)} />
                <StatTile
                  label="Flagged"
                  tone={data.flaggedCount > 0 ? colors.danger : colors.safe}
                  value={String(data.flaggedCount)}
                />
                <StatTile label="No price" value={String(data.unpricedCount)} />
              </View>
            </Card>

            {isSourceGap(data.pnlState) ? (
              <SourceNotice
                locked="Profit and loss history for any wallet unlocks when the MintLens API runs on the CoinGecko Analyst plan."
                none="CoinGecko has no trading record for this wallet."
                state={data.pnlState}
                what="This wallet's trading record"
              />
            ) : data.pnl && noRecord ? (
              <Card>
                <SectionHeader hint="From CoinGecko wallet PnL" title="Trading record" />
                <Txt variant="small">CoinGecko has no trading record for this wallet.</Txt>
              </Card>
            ) : data.pnl ? (
              <Card>
                {/* Two tiles, not three: "Unrealized" needs half the card's width on a 360 dp screen. */}
                <SectionHeader
                  hint={
                    data.pnl.tokensTraded === null
                      ? 'From CoinGecko wallet PnL'
                      : `From CoinGecko wallet PnL · ${data.pnl.tokensTraded} token${data.pnl.tokensTraded === 1 ? '' : 's'} traded`
                  }
                  title="Trading record"
                />
                <View style={styles.statRow}>
                  <StatTile
                    label="Realized"
                    tone={changeColor(data.pnl.realizedUsd)}
                    value={fmtUsd(data.pnl.realizedUsd)}
                  />
                  <StatTile
                    label="Unrealized"
                    tone={changeColor(data.pnl.unrealizedUsd)}
                    value={fmtUsd(data.pnl.unrealizedUsd)}
                  />
                </View>
                {biggestPnl.length > 0 ? (
                  <View style={styles.pnlHeader}>
                    <Txt style={{ flex: 1 }} variant="label">
                      Largest realized PnL by token
                    </Txt>
                    <Txt variant="caption">locked in by selling</Txt>
                  </View>
                ) : null}
                {biggestPnl.map((token) => (
                  <Pressable
                    key={token.mint}
                    onPress={() => router.push({ pathname: '/token/[mint]', params: { mint: token.mint } })}
                    style={styles.pnlRow}
                  >
                    <Txt style={{ flex: 1 }} variant="smallStrong">
                      {token.symbol}
                    </Txt>
                    <Txt color={changeColor(token.realizedPnlUsd)} variant="number">
                      {fmtUsd(token.realizedPnlUsd)}
                    </Txt>
                  </Pressable>
                ))}
              </Card>
            ) : data.tier === 'analyst' ? (
              <Notice
                icon="cloud-offline"
                message="CoinGecko did not answer for this wallet's trading record this time. Pull down to refresh."
                tone={colors.caution}
              />
            ) : (
              <Notice
                icon="lock-closed"
                message="Profit and loss history for any wallet unlocks when the MintLens API runs on the CoinGecko Analyst plan."
                tone={colors.violet}
              />
            )}

            <Card>
              <SectionHeader hint="Flagged first · tap a token for its X-Ray" title="Holdings" />
              {data.source === 'solana-rpc' ? (
                <Txt style={{ marginBottom: space.sm }} variant="caption">
                  {fallbackNote(data.balancesState)}
                </Txt>
              ) : null}
              {holdings.length === 0 ? (
                <Txt variant="small">This wallet holds no tokens on Solana mainnet.</Txt>
              ) : (
                holdings.map((holding, index) => (
                  // SOL and a wrapped-SOL token account share a mint: the native flag keeps their keys apart.
                  <View key={`${holding.mint}-${holding.isNative ? 'native' : 'token'}`}>
                    {index > 0 ? <Divider /> : null}
                    <HoldingRow
                      holding={holding}
                      onPress={() => router.push({ pathname: '/token/[mint]', params: { mint: holding.mint } })}
                    />
                  </View>
                ))
              )}
              {data.holdings.length > 12 ? (
                <Pressable onPress={() => setShowAll((value) => !value)} style={styles.more}>
                  <Txt color={colors.mint} variant="smallStrong">
                    {showAll ? 'Show fewer' : `Show all ${data.holdings.length}`}
                  </Txt>
                </Pressable>
              ) : null}
              {showAll && data.holdingsCount > data.holdings.length ? (
                <Txt style={{ textAlign: 'center' }} variant="caption">
                  The {data.holdings.length} largest of {data.holdingsCount} holdings are listed.
                </Txt>
              ) : null}
            </Card>

            <View style={styles.legend}>
              <Ionicons color={colors.textMuted} name="information-circle-outline" size={14} />
              <Txt style={{ flex: 1 }} variant="caption">
                Illiquid: under $10K of pool liquidity. Hard to exit: the position is 10% or more of the pool. Dumping:
                down 30% or more in 24 hours. No price: CoinGecko has none, or the wallet holds more tokens than one
                audit prices (60).
              </Txt>
            </View>
            <Attribution tier={data.tier} />
          </>
        ) : null}
      </ScrollView>
    </>
  )
}

export default function WalletRoute() {
  const params = useLocalSearchParams<{ address: string }>()
  const raw = (Array.isArray(params.address) ? params.address[0] : (params.address ?? '')).trim()
  const isName = /\.skr$/i.test(raw)
  const mainnet = useMainnetRpc()
  const resolved = useQuery({
    enabled: isName,
    queryFn: () => resolveSkrDomain(mainnet.rpc, raw.toLowerCase()),
    queryKey: ['resolve-skr', raw.toLowerCase(), mainnet.url],
    staleTime: 10 * 60_000,
  })

  const walletAddress = isName ? (resolved.data?.owner ?? null) : isMintLike(raw) ? raw : null

  return (
    <Screen glow={colors.violet}>
      {walletAddress ? (
        <Audit displayName={isName ? raw.toLowerCase() : null} key={walletAddress} walletAddress={walletAddress} />
      ) : (
        <>
          <ScreenHeader subtitle={raw} title="Wallet audit" />
          <View style={styles.content}>
            {isName && resolved.isPending ? (
              <StateView
                icon="at"
                message="Looking up the owner on Solana mainnet…"
                title={`Resolving ${raw}`}
                tone={colors.violet}
              />
            ) : isName && resolved.isError ? (
              <StateView
                actionIcon="refresh"
                actionLabel="Try again"
                icon="cloud-offline"
                message="The Solana RPC did not answer."
                onAction={() => void resolved.refetch()}
                title="Could not resolve the name"
                tone={colors.caution}
              />
            ) : isName ? (
              <StateView
                icon="help-circle"
                message="No wallet owns this .skr name."
                title={`${raw} is not registered`}
              />
            ) : (
              <StateView
                icon="alert-circle"
                message="Enter a Solana wallet address or a .skr name."
                title="That is not a wallet"
                tone={colors.caution}
              />
            )}
          </View>
        </>
      )}
    </Screen>
  )
}

const styles = StyleSheet.create({
  content: { paddingHorizontal: space.lg, paddingTop: space.xs, paddingBottom: space.xxl, gap: space.lg },
  tags: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  flags: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  statRow: { flexDirection: 'row', gap: 8 },
  holding: { flexDirection: 'row', alignItems: 'center', gap: space.md, paddingVertical: 10 },
  pnlHeader: { flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: space.lg },
  pnlRow: { flexDirection: 'row', alignItems: 'center', gap: space.md, paddingTop: 12 },
  more: { alignSelf: 'center', paddingVertical: 8, paddingHorizontal: 12 },
  legend: { flexDirection: 'row', alignItems: 'flex-start', gap: 8 },
})
