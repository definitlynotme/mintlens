import Ionicons from '@expo/vector-icons/Ionicons'
import { useQuery, type UseQueryResult } from '@tanstack/react-query'
import { useRouter } from 'expo-router'
import { ActivityIndicator, Pressable, StyleSheet, View } from 'react-native'

import { Button, Card, Divider, SectionHeader, Tag, Txt, type IconName } from '@/components/ui'
import { ApiError, api } from '@/lib/api/client'
import type {
  LookalikeCheck,
  LookalikeStatus,
  LpEvidence,
  LpExitCheck,
  LpExitStatus,
  SellProbeCheck,
  WalletHolding,
  XRayExtraResponse,
  XRayResponse,
} from '@/lib/api/contract'
import { USDC_MINT } from '@/lib/config'
import {
  floorDecimal,
  fmtAge,
  fmtAmount,
  fmtShare,
  fmtUsd,
  fromBaseUnits,
  shortAddress,
  toBaseUnits,
} from '@/lib/format'
import { haptic } from '@/lib/haptics'
import { alpha, colors, radius, space } from '@/lib/theme'

/**
 * Checks shown beside the verdict and never scored: can the main pool's liquidity be pulled in one transaction,
 * does a live Jupiter exit quote exist right now, and which other Solana tokens share the ticker.
 * Every line names where it was read; what could not be read says "not checked".
 */

export function useXRayExtra(mint: string | null | undefined) {
  return useQuery({
    queryKey: ['xray-extra', mint],
    queryFn: ({ signal }) => api.xrayExtra(mint as string, signal),
    enabled: Boolean(mint),
    staleTime: 60_000,
    gcTime: 10 * 60_000,
    // One more try for an upstream hiccup; a 404 (an API without this route) is final.
    retry: (count, error) => error instanceof ApiError && error.status >= 500 && count < 1,
  })
}

type Look = { label: string; color: string; icon: IconName }

/** A status this build does not know yet (a newer API) is shown as a neutral row, never a crash. */
const NEUTRAL: Look = { label: 'See note', color: colors.info, icon: 'information-circle' }

const EXIT_LOOK: Record<LpExitStatus, Look> = {
  pullable: { label: 'Yes, by a wallet', color: colors.danger, icon: 'close-circle' },
  withdrawn: { label: 'Already pulled', color: colors.danger, icon: 'close-circle' },
  unlocked: { label: 'Lock unconfirmed', color: colors.caution, icon: 'alert-circle' },
  partial: { label: 'Partly locked', color: colors.caution, icon: 'alert-circle' },
  locked: { label: 'No, locked', color: colors.safe, icon: 'checkmark-circle' },
  curve: { label: 'No LP yet', color: colors.safe, icon: 'checkmark-circle' },
  unclear: { label: 'Unclear', color: colors.info, icon: 'information-circle' },
  not_checked: { label: 'Not checked', color: colors.unknown, icon: 'remove-circle' },
}

const LOOKALIKE_LOOK: Record<LookalikeStatus, Look> = {
  original: { label: 'Original', color: colors.safe, icon: 'checkmark-circle' },
  lookalikes: { label: 'Possible lookalike', color: colors.caution, icon: 'alert-circle' },
  shared: { label: 'Shared ticker', color: colors.info, icon: 'information-circle' },
  largest: { label: 'Ranked first, unlisted', color: colors.info, icon: 'information-circle' },
  unique: { label: 'None found in search', color: colors.info, icon: 'information-circle' },
  not_checked: { label: 'Not checked', color: colors.unknown, icon: 'remove-circle' },
}

const lookOf = <K extends string>(table: Record<K, Look>, status: string): Look =>
  (table as Record<string, Look | undefined>)[status] ?? NEUTRAL

function sellProbeLook(probe: SellProbeCheck): Look {
  if (probe.status === 'unsellable')
    return { label: 'No exit route / unsellable', color: colors.danger, icon: 'close-circle' }
  if (probe.status === 'ok') {
    if (
      (probe.lossPct !== null && probe.lossPct >= 10) ||
      (probe.priceImpactPct !== null && probe.priceImpactPct >= 10)
    ) {
      return { label: 'High exit loss', color: colors.caution, icon: 'alert-circle' }
    }
    return { label: 'Exit route live on Jupiter', color: colors.safe, icon: 'checkmark-circle' }
  }
  return { label: 'Not checked', color: colors.unknown, icon: 'remove-circle' }
}

const SOURCE: Record<LpEvidence['source'], string> = { 'solana-rpc': 'Solana RPC', coingecko: 'CoinGecko' }

function Status({ color, icon, label }: { color: string; icon: IconName; label: string }) {
  return (
    <View style={styles.status}>
      <Ionicons color={color} name={icon} size={16} />
      <Txt color={color} numberOfLines={1} variant="smallStrong">
        {label}
      </Txt>
    </View>
  )
}

/**
 * High-priority banners shown right under the verdict ring (above the fold):
 *  1) Impostor / lookalike alert when this mint is unlisted and CoinGecko lists another token under the same ticker.
 *  2) Unsellable alert when Jupiter's live test sell finds no exit route.
 */
export function TopExtraBanners({ extra, symbol }: { extra: XRayExtraResponse | undefined; symbol: string }) {
  const router = useRouter()
  if (!extra) return null
  const lookalikeLeader = extra.lookalikes.status === 'lookalikes' ? extra.lookalikes.leader : null
  const unsellable = extra.sellProbe?.status === 'unsellable' ? extra.sellProbe : null
  if (!lookalikeLeader && !unsellable) return null

  return (
    <View style={{ gap: space.sm }}>
      {lookalikeLeader ? (
        <Card style={styles.bannerCard} tone={colors.danger}>
          <View style={styles.bannerHead}>
            <Ionicons color={colors.danger} name="warning" size={20} />
            <Txt color={colors.danger} style={{ flex: 1 }} variant="bodyStrong">
              Not the CoinGecko-listed ${symbol}
            </Txt>
          </View>
          <Txt variant="small">
            This token is unlisted. CoinGecko lists {lookalikeLeader.name} ({shortAddress(lookalikeLeader.mint, 6)})
            {lookalikeLeader.liquidityUsd !== null ? ` with ${fmtUsd(lookalikeLeader.liquidityUsd)} liquidity` : ''}{' '}
            under the same ticker.
          </Txt>
          <Pressable
            accessibilityLabel={`Open the CoinGecko-listed ${lookalikeLeader.symbol}`}
            accessibilityRole="button"
            onPress={() => {
              haptic.tap()
              router.push({ pathname: '/token/[mint]', params: { mint: lookalikeLeader.mint } })
            }}
            style={({ pressed }) => [styles.bannerAction, pressed && { opacity: 0.75 }]}
          >
            <Ionicons color={colors.mint} name="scan" size={16} />
            <Txt color={colors.mint} style={{ flex: 1 }} variant="smallStrong">
              Open CoinGecko-listed ${lookalikeLeader.symbol} ({shortAddress(lookalikeLeader.mint, 4)})
            </Txt>
            <Ionicons color={colors.mint} name="arrow-forward" size={16} />
          </Pressable>
        </Card>
      ) : null}

      {unsellable ? (
        <Card style={styles.bannerCard} tone={colors.danger}>
          <View style={styles.bannerHead}>
            <Ionicons color={colors.danger} name="hand-left" size={20} />
            <Txt color={colors.danger} style={{ flex: 1 }} variant="bodyStrong">
              No Jupiter exit route
            </Txt>
          </View>
          <Txt variant="small">{unsellable.summary}</Txt>
        </Card>
      ) : null}
    </View>
  )
}

/**
 * Position-sized exit estimate when the connected wallet holds this token: runs a live Jupiter
 * quote for selling the user's exact balance into USDC, alongside a one-tap exit into Guarded Swap.
 */
export function BagExitCard({ holding, xray }: { holding: WalletHolding | null | undefined; xray: XRayResponse }) {
  const router = useRouter()
  const balance = holding && holding.balance > 0 ? holding.balance : null
  const decimals = xray.token.decimals
  const sellableMint = xray.mint !== USDC_MINT
  const floored = balance !== null && decimals !== null && sellableMint ? floorDecimal(balance, decimals) : null
  const baseAmount = floored && decimals !== null ? toBaseUnits(floored, decimals) : null

  const quote = useQuery({
    queryKey: ['bag-exit-quote', xray.mint, baseAmount],
    queryFn: ({ signal }) =>
      api.swapQuote({ inputMint: xray.mint, outputMint: USDC_MINT, amount: baseAmount as string }, signal),
    enabled: Boolean(baseAmount),
    staleTime: 30_000,
    retry: false,
  })

  if (balance === null || !sellableMint) return null

  const outUsdc = quote.data ? fromBaseUnits(quote.data.outAmount, 6) : null
  const impact = quote.data?.guard.priceImpactPct ?? null
  const premium = quote.data?.guard.premiumVsCoinGeckoPct ?? null
  const noRoute = quote.error instanceof ApiError && quote.error.code === 'no_route'
  const severe = noRoute || (impact !== null && impact >= 10) || (premium !== null && premium >= 10)

  return (
    <Card style={{ gap: space.sm }} tone={severe ? colors.danger : colors.cyan}>
      <View style={styles.bannerHead}>
        <Ionicons color={severe ? colors.danger : colors.cyan} name="briefcase-outline" size={18} />
        <Txt style={{ flex: 1 }} variant="bodyStrong">
          Your bag exit
        </Txt>
        <Tag color={severe ? colors.danger : colors.cyan} label={`${fmtAmount(balance)} ${xray.token.symbol}`} />
      </View>

      {quote.isPending && baseAmount ? (
        <View style={styles.loading}>
          <ActivityIndicator color={colors.mint} size="small" />
          <Txt variant="small">Quoting a full-bag exit on Jupiter…</Txt>
        </View>
      ) : outUsdc !== null && quote.data ? (
        <>
          <Txt variant="small">
            Selling your {fmtAmount(balance)} {xray.token.symbol}
            {holding?.valueUsd !== null && holding?.valueUsd !== undefined ? ` (~${fmtUsd(holding.valueUsd)})` : ''} now
            returns <Txt variant="smallStrong">~{fmtUsd(outUsdc)} USDC</Txt>
            {impact !== null ? ` (${fmtShare(impact, 1)} impact)` : ''}.
          </Txt>
          {premium !== null && premium >= 2 ? (
            <Txt color={colors.caution} variant="caption">
              Route returns {fmtShare(premium, 1)} less than CoinGecko&apos;s quoted price.
            </Txt>
          ) : null}
          {quote.data.route.length > 0 ? (
            <Txt variant="caption">Route: {quote.data.route.join(' → ')} · Source: Jupiter + CoinGecko</Txt>
          ) : null}
        </>
      ) : noRoute ? (
        <Txt color={colors.danger} variant="small">
          Jupiter found no route to sell your {fmtAmount(balance)} {xray.token.symbol} into USDC right now.
        </Txt>
      ) : (
        <Txt variant="small">
          You hold {fmtAmount(balance)} {xray.token.symbol}
          {holding?.valueUsd !== null && holding?.valueUsd !== undefined ? ` (~${fmtUsd(holding.valueUsd)})` : ''}. Open
          Guarded Swap to quote a partial or full exit.
        </Txt>
      )}

      <Button
        full
        icon="swap-horizontal"
        label={`Sell ${xray.token.symbol} to USDC`}
        onPress={() => {
          haptic.tap()
          router.push({
            pathname: '/swap',
            params: { mint: xray.mint, side: 'sell', amount: 'max', out: USDC_MINT },
          })
        }}
        size="sm"
        variant={severe ? 'primary' : 'secondary'}
      />
    </Card>
  )
}

function SellProbeRow({ probe }: { probe: SellProbeCheck }) {
  const look = sellProbeLook(probe)
  return (
    <View style={{ gap: 6 }}>
      <View style={styles.rowHead}>
        <Txt style={{ flex: 1 }} variant="bodyStrong">
          Can you sell it right now?
        </Txt>
      </View>
      <Status {...look} />
      <Txt variant="small">{probe.summary}</Txt>
      {probe.status !== 'not_checked' && probe.probeUsd !== null ? (
        <Txt variant="caption">
          Exit quote: ${probe.probeUsd} → {probe.outUsd !== null ? `~${fmtUsd(probe.outUsd)}` : '$0'}
          {probe.priceImpactPct !== null ? ` · Impact ${fmtShare(probe.priceImpactPct, 1)}` : ''}
          {' · Source: Jupiter routing quote (not on-chain tx execution)'}
        </Txt>
      ) : null}
    </View>
  )
}

function ExitRow({ exit }: { exit: LpExitCheck }) {
  const look = lookOf(EXIT_LOOK, exit.status)
  return (
    <View style={{ gap: 6 }}>
      <View style={styles.rowHead}>
        <Txt style={{ flex: 1 }} variant="bodyStrong">
          Can the liquidity be pulled in one transaction?
        </Txt>
      </View>
      <Status {...look} />
      <Txt variant="small">{exit.summary}</Txt>
      {exit.evidence.map((item) => (
        <View key={item.text} style={styles.evidence}>
          <Ionicons
            color={colors.textMuted}
            name={item.source === 'solana-rpc' ? 'cube-outline' : 'stats-chart'}
            size={12}
          />
          <Txt style={{ flex: 1 }} variant="caption">
            {item.text}
          </Txt>
        </View>
      ))}
      <Txt variant="caption">
        {exit.pool ? `Main pool: ${exit.pool.dex} ${shortAddress(exit.pool.address)}` : 'No pool'}
        {exit.evidence.length > 0
          ? ` · Source: ${[...new Set(exit.evidence.map((e) => SOURCE[e.source]))].join(' + ')}`
          : ''}
      </Txt>
    </View>
  )
}

function LookalikeRow({ check, mint }: { check: LookalikeCheck; mint: string }) {
  const router = useRouter()
  const look = lookOf(LOOKALIKE_LOOK, check.status)
  const showLeader = (check.status === 'lookalikes' || check.status === 'shared') && check.leader
  const open = (target: string) => {
    haptic.tap()
    router.push({ pathname: '/token/[mint]', params: { mint: target } })
  }
  return (
    <View style={{ gap: 6 }}>
      <Txt variant="bodyStrong">Same ticker on Solana</Txt>
      <Status {...look} />
      <Txt variant="small">{check.summary}</Txt>
      {showLeader && check.leader ? (
        <Pressable
          accessibilityLabel={`X-Ray ${shortAddress(check.leader.mint)}`}
          accessibilityRole="button"
          onPress={() => open((check.leader as NonNullable<typeof check.leader>).mint)}
          style={({ pressed }) => [styles.leader, pressed && { opacity: 0.7 }]}
        >
          <Ionicons color={colors.mint} name="scan" size={16} />
          <Txt color={colors.mint} style={{ flex: 1 }} variant="smallStrong">
            X-Ray {shortAddress(check.leader.mint)}
          </Txt>
          <Ionicons color={colors.mint} name="arrow-forward" size={16} />
        </Pressable>
      ) : null}
      {check.ranked.length > 1 ? (
        <View style={styles.table}>
          {check.ranked.map((token, index) => {
            const self = token.mint === mint
            return (
              <Pressable
                disabled={self}
                key={token.mint}
                onPress={() => open(token.mint)}
                style={({ pressed }) => [styles.tableRow, self && styles.selfRow, pressed && { opacity: 0.7 }]}
              >
                <Txt color={colors.textMuted} style={{ width: 22 }} variant="caption">
                  {self && check.rank !== null ? check.rank : index + 1}
                </Txt>
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Txt numberOfLines={1} variant="smallStrong">
                    {self ? 'This token' : shortAddress(token.mint)}
                  </Txt>
                  <Txt numberOfLines={1} variant="caption">
                    {[
                      token.liquidityUsd !== null ? `liq ${fmtUsd(token.liquidityUsd)}` : 'liquidity not reported',
                      token.ageHours !== null ? `${fmtAge(token.ageHours)}+ old` : null,
                      token.gtScore !== null ? `GT ${Math.round(token.gtScore)}` : null,
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </Txt>
                </View>
                {token.listed ? <Tag color={colors.safe} label="CoinGecko listed" /> : null}
              </Pressable>
            )
          })}
        </View>
      ) : null}
      {check.status !== 'not_checked' ? <Txt variant="caption">{check.method} Source: CoinGecko.</Txt> : null}
    </View>
  )
}

export function ExtraChecksSection({
  mint,
  query: provided,
}: {
  mint: string
  query?: UseQueryResult<XRayExtraResponse, Error>
}) {
  const fallback = useXRayExtra(provided ? null : mint)
  const query = provided ?? fallback
  const data = query.data
  return (
    <Card>
      <SectionHeader hint="Shown beside the verdict. Not part of the score." title="Exit, sell test and lookalikes" />
      {data ? (
        <View style={{ gap: space.md }}>
          {data.sellProbe ? (
            <>
              <SellProbeRow probe={data.sellProbe} />
              <Divider />
            </>
          ) : null}
          <ExitRow exit={data.exit} />
          <Divider />
          <LookalikeRow check={data.lookalikes} mint={mint} />
        </View>
      ) : query.isError ? (
        <Txt variant="small">
          Not checked:{' '}
          {query.error instanceof ApiError && query.error.isNotFound
            ? 'this API does not offer these checks yet.'
            : 'the checks did not answer. Pull to refresh to try again.'}
        </Txt>
      ) : (
        <View style={styles.loading}>
          <ActivityIndicator color={colors.mint} size="small" />
          <Txt variant="small">Checking Jupiter exit route, pool LP and same-ticker tokens…</Txt>
        </View>
      )}
    </Card>
  )
}

const styles = StyleSheet.create({
  rowHead: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  status: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  evidence: { flexDirection: 'row', alignItems: 'flex-start', gap: 6, paddingLeft: 2 },
  bannerCard: { gap: space.sm, backgroundColor: alpha(colors.danger, 0.08) },
  bannerHead: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  bannerAction: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginTop: 2,
    paddingVertical: 10,
    paddingHorizontal: space.md,
    borderRadius: radius.sm,
    borderWidth: 1,
    borderColor: alpha(colors.mint, 0.45),
    backgroundColor: alpha(colors.mint, 0.1),
  },
  leader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingVertical: 10,
    paddingHorizontal: space.md,
    borderRadius: radius.sm,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    backgroundColor: colors.cardAlt,
  },
  table: { gap: 2, marginTop: 2 },
  tableRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingVertical: 6,
    paddingHorizontal: 6,
    borderRadius: radius.xs,
  },
  selfRow: { backgroundColor: colors.cardAlt },
  loading: { flexDirection: 'row', alignItems: 'center', gap: space.sm },
})
