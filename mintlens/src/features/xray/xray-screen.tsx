import { useQueryClient } from '@tanstack/react-query'
import { useRouter } from 'expo-router'
import { useEffect, useRef, useState } from 'react'
import { ActivityIndicator, RefreshControl, ScrollView, StyleSheet, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import { Attribution } from '@/components/attribution'
import { Screen, ScreenHeader } from '@/components/screen'
import { TokenAvatar } from '@/components/token-avatar'
import { Card, Notice, StateView, Txt } from '@/components/ui'
import { ActionBar, ShareSheet, StampSheet, WatchSheet } from '@/features/xray/actions'
import {
  AboutSection,
  ChartSection,
  Checklist,
  CoverageSection,
  CriticalFlags,
  FlowSection,
  Hero,
  HoldersSection,
  LiquiditySection,
  SecuritySection,
  SmartMoney,
  StatsGrid,
  WhaleTape,
  XRayLoading,
} from '@/features/xray/sections'
import { ApiError } from '@/lib/api/client'
import { useSearch, useXRay } from '@/lib/api/hooks'
import { describeError } from '@/lib/errors'
import { isMintLike } from '@/lib/extract'
import { fmtUsd, shortAddress } from '@/lib/format'
import { verdictHaptic } from '@/lib/haptics'
import { recordScan } from '@/lib/storage'
import { colors, space, verdictColor } from '@/lib/theme'

type SheetName = 'watch' | 'stamp' | 'share'

/** Shown when the address has no token data: often it is a pool or a wallet, so offer both ways forward. */
function NotAToken({ address }: { address: string }) {
  const router = useRouter()
  const search = useSearch(address)
  const hits = (search.data?.hits ?? []).filter((hit) => hit.mint !== address && hit.priceUsd !== null)
  return (
    <View style={{ gap: space.md }}>
      <StateView
        actionIcon="wallet-outline"
        actionLabel="Audit it as a wallet"
        icon="help-circle"
        message="CoinGecko has no token at this address. It may be a wallet, a pool, a mint with no liquidity pool yet, or a typo."
        onAction={() => router.replace({ pathname: '/wallet/[address]', params: { address } })}
        title="No market data for this address"
      />
      {search.isFetching ? <ActivityIndicator color={colors.mint} /> : null}
      {hits.length > 0 ? (
        <View style={{ gap: 8 }}>
          <Txt variant="label">Looks like a pool — X-Ray its token</Txt>
          {hits.slice(0, 3).map((hit) => (
            <Card
              key={hit.mint}
              onPress={() => router.replace({ pathname: '/token/[mint]', params: { mint: hit.mint } })}
              style={styles.hit}
            >
              <TokenAvatar size={36} symbol={hit.symbol} uri={hit.imageUrl} />
              <View style={{ flex: 1, minWidth: 0 }}>
                <Txt numberOfLines={1} variant="bodyStrong">
                  {hit.symbol}
                </Txt>
                <Txt numberOfLines={1} variant="caption">
                  {hit.name} · {hit.dex} · liquidity {fmtUsd(hit.liquidityUsd)}
                </Txt>
              </View>
            </Card>
          ))}
        </View>
      ) : null}
    </View>
  )
}

function listOf(parts: string[]): string {
  if (parts.length <= 1) return parts[0] ?? 'some data'
  return `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`
}

export function XRayScreen({ initialSheet = null, mint }: { initialSheet?: SheetName | null; mint: string }) {
  const insets = useSafeAreaInsets()
  const router = useRouter()
  const queryClient = useQueryClient()
  const valid = isMintLike(mint)
  const query = useXRay(valid ? mint : null)
  const xray = query.data
  const [sheet, setSheet] = useState<SheetName | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const announced = useRef<string | null>(null)
  const openedInitial = useRef(false)

  // "Watch a token you scanned" lands here with the watchdog sheet already open.
  useEffect(() => {
    if (!xray || !initialSheet || openedInitial.current) return
    openedInitial.current = true
    setSheet(initialSheet)
  }, [xray, initialSheet])

  // The verdict is felt before it is read — once per scan, not on every background refresh.
  useEffect(() => {
    if (!xray || announced.current === xray.mint) return
    announced.current = xray.mint
    void verdictHaptic(xray.risk.verdict)
  }, [xray])

  useEffect(() => {
    if (!xray) return
    recordScan({
      mint: xray.mint,
      symbol: xray.token.symbol,
      name: xray.token.name,
      imageUrl: xray.token.imageUrl,
      verdict: xray.risk.verdict,
      score: xray.risk.score,
    })
  }, [xray])

  async function refresh() {
    setRefreshing(true)
    try {
      await Promise.all([query.refetch(), queryClient.invalidateQueries({ queryKey: ['ohlcv', mint] })])
    } finally {
      setRefreshing(false)
    }
  }

  const notFound = query.error instanceof ApiError && query.error.isNotFound
  const problem = query.error ? describeError(query.error) : null

  return (
    <Screen glow={xray ? verdictColor(xray.risk.verdict) : colors.mint}>
      <ScreenHeader subtitle={shortAddress(mint, 6)} title={xray ? `${xray.token.symbol} X-Ray` : 'X-Ray'} />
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
        {!valid ? (
          <StateView
            icon="alert-circle"
            message="A Solana token address is 32–44 base58 characters."
            title="That is not a Solana address"
            tone={colors.caution}
          />
        ) : xray ? (
          <>
            <Hero xray={xray} />
            {xray.risk.incomplete ? (
              <Notice
                actionLabel={refreshing ? undefined : 'Rescan'}
                icon="cloud-offline"
                message={
                  xray.risk.verdict === 'DANGER'
                    ? `Not checked: ${listOf(xray.risk.gaps)}. The red flags below stand on their own.`
                    : `Not checked: ${listOf(xray.risk.gaps)}. MintLens will not call a token low risk until it is. Rescan in a moment.`
                }
                onAction={() => void refresh()}
                tone={colors.caution}
              />
            ) : null}
            <CriticalFlags flags={xray.risk.criticalFlags} />
            <ChartSection xray={xray} />
            <StatsGrid xray={xray} />
            <Checklist xray={xray} />
            <HoldersSection xray={xray} />
            <FlowSection xray={xray} />
            <LiquiditySection xray={xray} />
            <WhaleTape xray={xray} />
            <SmartMoney xray={xray} />
            <SecuritySection xray={xray} />
            <AboutSection xray={xray} />
            <CoverageSection xray={xray} />
            <Attribution tier={xray.tier} />
            <Txt color={colors.textFaint} style={{ textAlign: 'center' }} variant="caption">
              MintLens screens for risk. It cannot promise a token is safe, and nothing here is financial advice.
            </Txt>
          </>
        ) : notFound ? (
          <NotAToken address={mint} />
        ) : problem ? (
          <StateView
            actionIcon="refresh"
            actionLabel={problem.retryable ? 'Try again' : undefined}
            icon="cloud-offline"
            message={problem.message}
            onAction={() => void query.refetch()}
            title={problem.title}
            tone={colors.caution}
          />
        ) : (
          <XRayLoading mint={mint} />
        )}
      </ScrollView>

      {xray ? (
        <>
          <ActionBar
            bottomInset={insets.bottom}
            onShare={() => setSheet('share')}
            onStamp={() => setSheet('stamp')}
            onSwap={() => router.push({ pathname: '/swap', params: { mint: xray.mint } })}
            onWatch={() => setSheet('watch')}
            xray={xray}
          />
          <WatchSheet onClose={() => setSheet(null)} visible={sheet === 'watch'} xray={xray} />
          <StampSheet onClose={() => setSheet(null)} visible={sheet === 'stamp'} xray={xray} />
          <ShareSheet onClose={() => setSheet(null)} visible={sheet === 'share'} xray={xray} />
        </>
      ) : null}
    </Screen>
  )
}

const styles = StyleSheet.create({
  content: { paddingHorizontal: space.lg, paddingTop: space.xs, paddingBottom: space.xxl, gap: space.md },
  hit: { flexDirection: 'row', alignItems: 'center', gap: space.md },
})
