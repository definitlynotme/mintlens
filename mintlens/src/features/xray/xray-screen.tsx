import Ionicons from '@expo/vector-icons/Ionicons'
import { useQueryClient } from '@tanstack/react-query'
import { useRouter } from 'expo-router'
import { useEffect, useRef, useState, type ComponentRef } from 'react'
import { ActivityIndicator, RefreshControl, ScrollView, StyleSheet, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import { Attribution, AttributionInline } from '@/components/attribution'
import { Screen, ScreenHeader } from '@/components/screen'
import { TokenAvatar } from '@/components/token-avatar'
import { Button, Card, Notice, StateView, Txt } from '@/components/ui'
import { PinTokenButton } from '@/features/home-surfaces/pin-token-button'
import { useWalletSession } from '@/features/wallet/data-access/use-wallet-session'
import { ActionBar, ShareSheet, StampSheet, WatchSheet } from '@/features/xray/actions'
import { BagExitCard, ContractIdentityBanner, ExtraChecksSection, useXRayExtra } from '@/features/xray/extra-checks'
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
import type { SearchHit } from '@/lib/api/contract'
import { useAlerts, useSearch, useWalletAudit, useXRay } from '@/lib/api/hooks'
import { describeError } from '@/lib/errors'
import { isMintLike, isPoolTerm } from '@/lib/extract'
import { fmtUsd, shortAddress } from '@/lib/format'
import { verdictHaptic } from '@/lib/haptics'
import { recordScan } from '@/lib/storage'
import { colors, space, verdictColor } from '@/lib/theme'

type SheetName = 'watch' | 'stamp' | 'share'

/** Shown while a pool or an unknown address is matched to the token it trades. */
function Resolving({ message }: { message: string }) {
  return (
    <View style={{ gap: space.md }}>
      <StateView icon="git-network" message={message} title="Resolving this address…" tone={colors.mint} />
      <ActivityIndicator color={colors.mint} />
    </View>
  )
}

/**
 * Shown when CoinGecko has no token at the address and the address did not resolve to a single
 * token: several candidates to pick from, or nothing at all (a wallet, a fresh mint, a typo).
 */
function NotAToken({
  address,
  candidates,
  onRetry,
  searchFailed,
}: {
  address: string
  candidates: SearchHit[]
  onRetry: () => void
  searchFailed: boolean
}) {
  const router = useRouter()
  if (candidates.length > 0) {
    return (
      <View style={{ gap: space.md }}>
        <StateView
          icon="git-network"
          message="CoinGecko has no token at this address, but these tokens trade in pools there."
          title="Pick the token to X-Ray"
        />
        <View style={{ gap: 8 }}>
          {candidates.slice(0, 4).map((hit) => (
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
                  {[
                    hit.verified === true ? 'CoinGecko listed' : hit.verified === false ? 'Unlisted' : null,
                    hit.name,
                    hit.dex,
                    hit.liquidityUsd !== null && hit.verified !== false ? `pool ${fmtUsd(hit.liquidityUsd)}` : null,
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </Txt>
              </View>
              <Ionicons color={colors.mint} name="arrow-forward" size={18} />
            </Card>
          ))}
          <AttributionInline />
        </View>
      </View>
    )
  }
  return (
    <View style={{ gap: space.md }}>
      <StateView
        actionIcon="wallet-outline"
        actionLabel="Audit it as a wallet"
        icon="help-circle"
        message="CoinGecko has no token or pool at this address. It may be a wallet, a mint with no liquidity pool yet, or a typo."
        onAction={() => router.replace({ pathname: '/wallet/[address]', params: { address } })}
        title="No market data for this address"
      />
      {searchFailed ? (
        <Notice
          actionLabel="Try again"
          icon="cloud-offline"
          message="Could not check whether this address is a pool."
          onAction={onRetry}
          tone={colors.caution}
        />
      ) : null}
    </View>
  )
}

/**
 * The end of the line for a pool link (DexScreener, GeckoTerminal pools, Photon, Axiom…) that search could not
 * tie to a token, or could not check at all.
 */
function PoolUnresolved({
  failure,
  onRetry,
  tokenAddress,
}: {
  failure: { message: string; title: string } | null
  onRetry: () => void
  /** The link's address when it is a well-formed address with its case intact (could be the token itself). */
  tokenAddress: string | null
}) {
  const router = useRouter()
  // Back to Lens (not a second copy of it on top of this screen), with the search box ready to type in.
  const searchInstead = () => router.dismissTo({ pathname: '/', params: { focus: String(Date.now()) } })
  if (failure) {
    return (
      <View style={{ gap: space.md }}>
        <StateView
          actionIcon="refresh"
          actionLabel="Try again"
          icon="cloud-offline"
          message={failure.message}
          onAction={onRetry}
          title="Could not look up this pool"
          tone={colors.caution}
        />
        <Button
          icon="search"
          label="Search in MintLens"
          onPress={searchInstead}
          size="sm"
          style={{ alignSelf: 'center' }}
          variant="ghost"
        />
      </View>
    )
  }
  return (
    <View style={{ gap: space.md }}>
      <StateView
        actionIcon="search"
        actionLabel="Search in MintLens"
        icon="git-network"
        message="MintLens could not match this pool link to a token. Search for the token by its name or ticker instead."
        onAction={searchInstead}
        title="No token found for this pool"
      />
      {/* Some links put the token's own address where the pool goes. Only offered when the case survived. */}
      {tokenAddress ? (
        <Button
          icon="scan"
          label="X-Ray it as a token address"
          onPress={() => router.replace({ pathname: '/token/[mint]', params: { mint: tokenAddress } })}
          size="sm"
          style={{ alignSelf: 'center' }}
          variant="ghost"
        />
      ) : null}
    </View>
  )
}

function listOf(parts: string[]): string {
  if (parts.length <= 1) return parts[0] ?? 'some data'
  return `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`
}

export function XRayScreen({
  initialSheet = null,
  mint,
  via = null,
}: {
  initialSheet?: SheetName | null
  mint: string
  /** The link named a pool or an explorer account, not a token for certain. */
  via?: 'pool' | 'account' | null
}) {
  const insets = useSafeAreaInsets()
  const router = useRouter()
  const queryClient = useQueryClient()
  // A pool link only names a pool (DexScreener even lowercases it), so it is never scanned as a token itself: search
  // says which token trades there.
  const poolLink = via === 'pool'
  const valid = poolLink ? isPoolTerm(mint) : isMintLike(mint)
  const query = useXRay(valid && !poolLink ? mint : null)
  const xray = query.data
  const extra = useXRayExtra(xray ? xray.mint : null)
  const session = useWalletSession()
  const audit = useWalletAudit(session.address)
  const heldHolding = xray ? (audit.data?.holdings.find((holding) => holding.mint === xray.mint) ?? null) : null
  // Only the count of watchdogs on this token: read once, kept current by the watch sheet, never polled.
  const alerts = useAlerts(session.token, false)
  const watching = (alerts.data?.alerts ?? []).filter((rule) => rule.mint === mint && rule.enabled).length
  const [sheet, setSheet] = useState<SheetName | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const announced = useRef<string | null>(null)
  const openedInitial = useRef(false)
  const scroller = useRef<ComponentRef<typeof ScrollView>>(null)
  const extraY = useRef(0)
  const lookalikeOffsetY = useRef(0)

  function scrollToCompare() {
    const target = extraY.current + lookalikeOffsetY.current
    if (target > 0) scroller.current?.scrollTo({ animated: true, y: Math.max(0, target - 12) })
  }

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
      verified: xray.token.verified,
    })
  }, [xray])

  const notFound = query.error instanceof ApiError && query.error.isNotFound
  const problem = query.error ? describeError(query.error) : null
  // Addresses are compared case-blind (DexScreener lowercases them). A token named for the address itself is never a
  // match: older APIs echo an unknown address back as a placeholder hit, and following it would go round in circles.
  const needle = mint.toLowerCase()
  const isEcho = (address: string) => address.toLowerCase() === needle
  // The X-Ray's 404 for a pool address names the token the pool trades: no search needed.
  const poolHint = query.error instanceof ApiError && notFound ? query.error.pool : null
  const hinted = poolHint && isMintLike(poolHint.mint) && !isEcho(poolHint.mint) ? poolHint.mint : null

  // A pool link is matched to its token right away; any other address only once CoinGecko says it has no token there.
  const lookupTerm = valid && (poolLink || (notFound && !hinted)) ? mint : ''
  const lookup = useSearch(lookupTerm)
  const answer = lookupTerm ? lookup.data : undefined
  const candidates = (answer?.hits ?? []).filter((hit) => !isEcho(hit.mint))
  const direct = answer?.addressMatch
  const named = typeof direct?.mint === 'string' && isMintLike(direct.mint) ? direct.mint : null
  const resolved =
    hinted ??
    (poolLink
      ? // The API names the token outright; leaving the pool view drops the "pool" hint, so even the same address
        // is not a loop: it is scanned as a token next.
        (named ?? candidates.find((hit) => hit.topPool.toLowerCase() === needle)?.mint ?? null)
      : ((named && !isEcho(named) ? named : null) ??
        (candidates.find((hit) => hit.topPool === mint) ?? (candidates.length === 1 ? candidates[0] : null))?.mint ??
        null))
  const lookingUp = lookupTerm !== '' && !lookup.isError && (lookup.isPending || (lookup.isFetching && !lookup.data))
  const lookupFailure = lookupTerm && lookup.isError && !lookup.data ? describeError(lookup.error) : null
  const resolvedMint = xray ? null : resolved
  // An explorer link that is neither a token nor a pool points at a wallet.
  const walletInstead =
    via === 'account' &&
    notFound &&
    lookupTerm !== '' &&
    !lookingUp &&
    !lookup.isError &&
    !resolvedMint &&
    candidates.length === 0

  useEffect(() => {
    if (resolvedMint) router.replace({ pathname: '/token/[mint]', params: { mint: resolvedMint } })
    else if (walletInstead) router.replace({ pathname: '/wallet/[address]', params: { address: mint } })
  }, [mint, resolvedMint, router, walletInstead])

  async function refresh() {
    setRefreshing(true)
    try {
      // A pool link has no scan of its own to refresh (and a disabled query would still fetch if asked to).
      if (valid && !poolLink)
        await Promise.all([
          query.refetch(),
          queryClient.invalidateQueries({ queryKey: ['ohlcv', mint] }),
          queryClient.invalidateQueries({ queryKey: ['xray-extra', mint] }),
        ])
      else if (valid) await lookup.refetch()
    } finally {
      setRefreshing(false)
    }
  }

  return (
    <Screen glow={xray ? verdictColor(xray.risk.verdict) : colors.mint}>
      <ScreenHeader
        right={xray ? <PinTokenButton mint={xray.mint} symbol={xray.token.symbol} /> : undefined}
        subtitle={shortAddress(mint, 6)}
        title={xray ? `${xray.token.symbol} X-Ray` : 'X-Ray'}
      />
      <ScrollView
        // Without the action bar nothing else keeps the end of the page clear of the system navigation bar.
        contentContainerStyle={[styles.content, !xray && { paddingBottom: insets.bottom + space.xxl }]}
        ref={scroller}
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
            <ContractIdentityBanner extra={extra} onCompare={scrollToCompare} xray={xray} />
            <Hero xray={xray} />
            {/* CoinGecko asks for credit next to the data it powers: right under the verdict, on the first screen. */}
            <AttributionInline />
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
            <BagExitCard holding={heldHolding} xray={xray} />
            <ChartSection xray={xray} />
            <StatsGrid xray={xray} />
            <Checklist xray={xray} />
            <View
              onLayout={(event) => {
                extraY.current = event.nativeEvent.layout.y
              }}
            >
              <ExtraChecksSection
                mint={xray.mint}
                onLookalikeLayout={(offsetY) => {
                  lookalikeOffsetY.current = offsetY
                }}
                query={extra}
              />
            </View>
            <HoldersSection xray={xray} />
            <FlowSection xray={xray} />
            <LiquiditySection xray={xray} />
            <WhaleTape xray={xray} />
            <SmartMoney xray={xray} />
            <SecuritySection xray={xray} />
            <AboutSection xray={xray} />
            <CoverageSection xray={xray} />
            <Attribution tier={xray.tier} />
            <Txt style={{ textAlign: 'center' }} variant="caption">
              MintLens screens for risk. It cannot promise a token is safe, and nothing here is financial advice.
            </Txt>
          </>
        ) : resolvedMint || walletInstead || ((notFound || poolLink) && lookingUp) ? (
          <Resolving
            message={
              poolLink || hinted ? 'Finding the token this pool trades.' : 'Checking whether it is a pool or a wallet.'
            }
          />
        ) : poolLink ? (
          <PoolUnresolved
            failure={lookupFailure}
            onRetry={() => void lookup.refetch()}
            // A lowercased DexScreener address has no capitals left: as a token address it would only fail.
            tokenAddress={/[A-Z]/.test(mint) && isMintLike(mint) ? mint : null}
          />
        ) : notFound ? (
          <NotAToken
            address={mint}
            candidates={candidates}
            onRetry={() => void lookup.refetch()}
            searchFailed={lookup.isError}
          />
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
            extraChecking={extra.isPending || (extra.isFetching && !extra.data)}
            extraUnverified={extra.isError || extra.data?.lookalikes.status === 'not_checked'}
            lookalikeLeader={extra.data?.lookalikes.status === 'lookalikes' ? extra.data.lookalikes.leader : null}
            onOpenListed={(listedMint) => router.push({ pathname: '/token/[mint]', params: { mint: listedMint } })}
            onShare={() => setSheet('share')}
            onStamp={() => setSheet('stamp')}
            onSwap={() => router.push({ pathname: '/swap', params: { mint: xray.mint } })}
            onWatch={() => setSheet('watch')}
            unsellable={extra.data?.sellProbe?.status === 'unsellable'}
            watching={watching}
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
