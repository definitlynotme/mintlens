import Ionicons from '@expo/vector-icons/Ionicons'
import { resolveSkrDomain } from '@solana-mobile/skr-domain'
import { address as toAddress } from '@solana/kit'
import { useQuery } from '@tanstack/react-query'
import * as Clipboard from 'expo-clipboard'
import { useLocalSearchParams, useRouter } from 'expo-router'
import { useState } from 'react'
import { Pressable, RefreshControl, ScrollView, StyleSheet, View } from 'react-native'

import { Attribution } from '@/components/attribution'
import { ShareBar } from '@/components/charts'
import { Screen, ScreenHeader } from '@/components/screen'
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
import { mainnetRpc } from '@/features/wallet/data-access/mainnet-rpc'
import { useGetPrimarySkrDomain } from '@/features/wallet/data-access/use-get-primary-skr-domain'
import { useHasSeekerGenesisToken } from '@/features/wallet/data-access/use-has-seeker-genesis-token'
import type { HoldingFlag, WalletHolding } from '@/lib/api/contract'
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
  unpriced: { label: 'No market', color: colors.textMuted },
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
          {holding.liquidityUsd !== null ? `· pool liquidity ${fmtUsd(holding.liquidityUsd)}` : ''}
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

function Audit({ displayName, walletAddress }: { displayName: string | null; walletAddress: string }) {
  const router = useRouter()
  const notify = useNotify()
  const audit = useWalletAudit(walletAddress)
  const address = toAddress(walletAddress)
  const genesis = useHasSeekerGenesisToken(address)
  const primaryName = useGetPrimarySkrDomain(address)
  const [refreshing, setRefreshing] = useState(false)
  const [showAll, setShowAll] = useState(false)
  const data = audit.data
  const name = displayName ?? primaryName.data ?? null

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

  const holdings = data ? (showAll ? data.holdings : data.holdings.slice(0, 12)) : []
  const safeValue = data ? Math.max(0, data.totalValueUsd - data.flaggedValueUsd) : 0

  return (
    <>
      <ScreenHeader
        right={<IconButton accessibilityLabel="Copy address" icon="copy-outline" onPress={copy} />}
        subtitle={shortAddress(walletAddress, 8)}
        title={name ?? 'Wallet audit'}
      />
      <ScrollView
        contentContainerStyle={styles.content}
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
                <StatTile label="No market" value={String(data.unpricedCount)} />
              </View>
            </Card>

            {data.pnl ? (
              <Card>
                <SectionHeader hint="From CoinGecko wallet PnL" title="Trading record" />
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
                  <StatTile
                    label="Tokens"
                    value={data.pnl.tokensTraded === null ? '—' : String(data.pnl.tokensTraded)}
                  />
                </View>
                {data.pnl.tokens.slice(0, 5).map((token) => (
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
            ) : (
              <Notice
                icon="lock-closed"
                message="Profit and loss history for any wallet unlocks when the MintLens API runs on the CoinGecko Analyst plan. Balances below are read from Solana and priced by CoinGecko."
                tone={colors.violet}
              />
            )}

            <Card>
              <SectionHeader hint="Flagged first · tap a token for its X-Ray" title="Holdings" />
              {holdings.length === 0 ? (
                <Txt variant="small">This wallet holds no tokens on Solana mainnet.</Txt>
              ) : (
                holdings.map((holding, index) => (
                  <View key={holding.mint}>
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
            </Card>

            <View style={styles.legend}>
              <Ionicons color={colors.textMuted} name="information-circle-outline" size={14} />
              <Txt style={{ flex: 1 }} variant="caption">
                Illiquid: under $10K of pool liquidity. Hard to exit: the position is 10% or more of the pool. Dumping:
                down 30% or more in 24 hours.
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
  const resolved = useQuery({
    enabled: isName,
    queryFn: () => resolveSkrDomain(mainnetRpc, raw.toLowerCase()),
    queryKey: ['resolve-skr', raw.toLowerCase()],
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
  pnlRow: { flexDirection: 'row', alignItems: 'center', gap: space.md, paddingTop: 12 },
  more: { alignSelf: 'center', paddingVertical: 8, paddingHorizontal: 12 },
  legend: { flexDirection: 'row', alignItems: 'flex-start', gap: 8 },
})
