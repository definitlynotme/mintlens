import Ionicons from '@expo/vector-icons/Ionicons'
import * as Linking from 'expo-linking'
import { useLocalSearchParams, useRouter } from 'expo-router'
import { useState } from 'react'
import { Pressable, RefreshControl, ScrollView, StyleSheet, View, type LayoutChangeEvent } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import { Attribution } from '@/components/attribution'
import { Sparkline } from '@/components/charts'
import { Screen, ScreenHeader } from '@/components/screen'
import { isSourceGap, SourceNotice } from '@/components/source-notice'
import { TokenAvatar } from '@/components/token-avatar'
import { Card, Divider, Notice, SectionHeader, Skeleton, StatTile, StateView, Tag, Txt } from '@/components/ui'
import { useRwa } from '@/lib/api/hooks'
import { describeError } from '@/lib/errors'
import { fmtPct, fmtPrice, fmtShare, fmtUsd, shortAddress } from '@/lib/format'
import { haptic } from '@/lib/haptics'
import { changeColor, colors, space } from '@/lib/theme'

const ASSET_LABEL = { stock: 'Tokenized stock', etf: 'Tokenized ETF', commodity: 'Tokenized commodity' } as const

export default function RwaRoute() {
  const router = useRouter()
  const insets = useSafeAreaInsets()
  const params = useLocalSearchParams<{ id: string }>()
  const id = Array.isArray(params.id) ? params.id[0] : params.id
  const rwa = useRwa(id)
  const [refreshing, setRefreshing] = useState(false)
  const [chartWidth, setChartWidth] = useState(0)
  const data = rwa.data

  async function refresh() {
    setRefreshing(true)
    try {
      await rwa.refetch()
    } finally {
      setRefreshing(false)
    }
  }

  return (
    <Screen glow={colors.cyan}>
      <ScreenHeader
        subtitle={data ? ASSET_LABEL[data.assetType] : undefined}
        title={data?.symbol ?? 'Tokenized asset'}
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
        {rwa.isPending ? (
          <>
            <Skeleton height={210} radius={18} />
            <Skeleton height={180} radius={18} />
          </>
        ) : rwa.isError && !data ? (
          <StateView
            actionIcon="refresh"
            actionLabel="Try again"
            icon="cloud-offline"
            message={describeError(rwa.error).message}
            onAction={() => void rwa.refetch()}
            title="Could not load this asset"
            tone={colors.caution}
          />
        ) : data ? (
          <>
            <Card style={{ gap: space.md }}>
              <View style={styles.inline}>
                <TokenAvatar size={46} symbol={data.symbol} uri={data.imageUrl} />
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Txt numberOfLines={1} variant="h2">
                    {data.name}
                  </Txt>
                  <Txt variant="caption">{ASSET_LABEL[data.assetType]} · price aggregated by CoinGecko</Txt>
                </View>
              </View>
              <View style={styles.priceRow}>
                <Txt variant="display">{fmtPrice(data.priceUsd)}</Txt>
                <Txt color={changeColor(data.change24hPct)} variant="h3">
                  {fmtPct(data.change24hPct, 2)}
                </Txt>
              </View>
              <View onLayout={(event: LayoutChangeEvent) => setChartWidth(Math.round(event.nativeEvent.layout.width))}>
                {chartWidth > 0 && data.sparkline.length >= 2 ? (
                  <Sparkline data={data.sparkline} height={90} width={chartWidth} />
                ) : (
                  <View style={{ height: 90 }} />
                )}
              </View>
              <Txt variant="caption">7-day trend</Txt>
              <View style={styles.statRow}>
                <StatTile label="Market cap" value={fmtUsd(data.marketCapUsd)} />
                <StatTile label="24h volume" value={fmtUsd(data.volume24hUsd)} />
                <StatTile label="Perps OI" value={fmtUsd(data.perpsOpenInterestUsd)} />
              </View>
            </Card>

            <Card>
              <SectionHeader
                hint="Does the on-chain price track the real asset? X-Ray the token before you buy."
                title="On Solana"
              />
              {data.solanaTokens.length === 0 ? (
                <Txt variant="small">CoinGecko lists no Solana token for this asset yet.</Txt>
              ) : (
                data.solanaTokens.map((token, index) => {
                  const off = token.premiumPct !== null && Math.abs(token.premiumPct) >= 1
                  // No price, depth or volume at all: no pool trades it yet. Said so, not shown as broken dashes.
                  const unpriced = token.priceUsd === null && token.liquidityUsd === null && token.volume24hUsd === null
                  return (
                    <View key={token.mint}>
                      {index > 0 ? <Divider /> : null}
                      <Pressable
                        onPress={() => {
                          haptic.tap()
                          router.push({ pathname: '/token/[mint]', params: { mint: token.mint } })
                        }}
                        style={({ pressed }) => [styles.tokenRow, pressed && { opacity: 0.7 }]}
                      >
                        <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
                          <Txt numberOfLines={1} variant="bodyStrong">
                            {token.symbol}
                            {token.issuer ? <Txt variant="caption">{`  by ${token.issuer}`}</Txt> : null}
                          </Txt>
                          <Txt numberOfLines={1} variant="caption">
                            {unpriced
                              ? `${shortAddress(token.mint, 5)} · no Solana pool found yet`
                              : `${shortAddress(token.mint, 5)} · liquidity ${fmtUsd(token.liquidityUsd)} · vol ${fmtUsd(token.volume24hUsd)}`}
                          </Txt>
                          {token.premiumPct !== null ? (
                            <Tag
                              color={off ? colors.caution : colors.safe}
                              icon={off ? 'alert' : 'checkmark'}
                              // Short enough to fit beside the price at a large font size; the section asks whether
                              // the on-chain price tracks the real asset, so the reference goes without saying.
                              label={`${fmtShare(Math.abs(token.premiumPct), 2)} ${token.premiumPct >= 0 ? 'premium' : 'discount'}`}
                            />
                          ) : null}
                        </View>
                        {unpriced ? null : <Txt variant="number">{fmtPrice(token.priceUsd)}</Txt>}
                        <Ionicons color={colors.mint} name="scan" size={18} />
                      </Pressable>
                    </View>
                  )
                })
              )}
            </Card>

            {data.otherChains.length > 0 ? (
              <Card>
                <SectionHeader title="Also issued on" />
                <View style={styles.wrap}>
                  {data.otherChains.slice(0, 12).map((item) => (
                    <Tag
                      color={colors.textSecondary}
                      key={`${item.chain}-${item.symbol}`}
                      label={`${item.chain} · ${item.symbol}`}
                    />
                  ))}
                </View>
              </Card>
            ) : null}

            <Card>
              <SectionHeader hint="Price, spread and ±2% depth per venue" title="Where it trades" />
              {isSourceGap(data.venuesState) ? (
                <SourceNotice
                  locked="Venue-by-venue spreads and depth unlock when the MintLens API runs on the CoinGecko Analyst plan."
                  none="CoinGecko lists no trading venues for this asset."
                  state={data.venuesState}
                  what="The venue list"
                />
              ) : data.venues === null ? (
                data.tier === 'analyst' ? (
                  <Notice
                    icon="cloud-offline"
                    message="CoinGecko did not answer for this section this time. Pull down to refresh."
                    tone={colors.caution}
                  />
                ) : (
                  <Notice
                    icon="lock-closed"
                    message="Venue-by-venue spreads and depth unlock when the MintLens API runs on the CoinGecko Analyst plan."
                    tone={colors.violet}
                  />
                )
              ) : data.venues.length === 0 ? (
                <Txt variant="small">No venues reported.</Txt>
              ) : (
                data.venues.slice(0, 10).map((venue, index) => (
                  <View key={`${venue.market}-${venue.pair}-${index}`}>
                    {index > 0 ? <Divider /> : null}
                    <Pressable
                      disabled={!venue.tradeUrl}
                      onPress={() => venue.tradeUrl && Linking.openURL(venue.tradeUrl).catch(() => undefined)}
                      style={styles.tokenRow}
                    >
                      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                        <Txt numberOfLines={1} variant="smallStrong">
                          {venue.market}
                          {venue.isDex ? '  · DEX' : ''}
                        </Txt>
                        <Txt numberOfLines={1} variant="caption">
                          {venue.pair} · vol {fmtUsd(venue.volumeUsd)}
                          {venue.spreadPct !== null ? ` · spread ${fmtShare(venue.spreadPct, 2)}` : ''}
                        </Txt>
                        {venue.depthUpUsd !== null || venue.depthDownUsd !== null ? (
                          <Txt variant="caption">
                            depth +2% {fmtUsd(venue.depthUpUsd)} · −2% {fmtUsd(venue.depthDownUsd)}
                          </Txt>
                        ) : null}
                      </View>
                      <Txt variant="number">{fmtPrice(venue.priceUsd)}</Txt>
                    </Pressable>
                  </View>
                ))
              )}
            </Card>

            <Attribution tier={data.tier} />
          </>
        ) : null}
      </ScrollView>
    </Screen>
  )
}

const styles = StyleSheet.create({
  content: { paddingHorizontal: space.lg, paddingTop: space.xs, paddingBottom: space.xxl, gap: space.lg },
  inline: { flexDirection: 'row', alignItems: 'center', gap: space.md },
  wrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  priceRow: { flexDirection: 'row', alignItems: 'baseline', gap: 10 },
  statRow: { flexDirection: 'row', gap: 8 },
  tokenRow: { flexDirection: 'row', alignItems: 'center', gap: space.md, paddingVertical: 10 },
})
