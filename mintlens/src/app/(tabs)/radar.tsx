import Ionicons from '@expo/vector-icons/Ionicons'
import { LinearGradient } from 'expo-linear-gradient'
import { useRouter } from 'expo-router'
import { useRef, useState, type ComponentRef } from 'react'
import { Pressable, RefreshControl, ScrollView, StyleSheet, View } from 'react-native'

import { Attribution } from '@/components/attribution'
import { PoolRow, RwaRow } from '@/components/rows'
import { Screen, TabHeader } from '@/components/screen'
import { isSourceGap, SourceNotice } from '@/components/source-notice'
import { TokenAvatar } from '@/components/token-avatar'
import { Card, Chip, Divider, Notice, Segmented, Skeleton, StateView, Tag, Txt, type IconName } from '@/components/ui'
import type { PoolCard, RadarResponse, SkrSpotlight } from '@/lib/api/contract'
import { useRadar } from '@/lib/api/hooks'
import { describeError } from '@/lib/errors'
import { fmtCount, fmtPct, fmtPrice, fmtUsd, timeAgo } from '@/lib/format'
import { haptic } from '@/lib/haptics'
import { useScreenFocused, useTicker } from '@/lib/hooks'
import { alpha, changeColor, colors, radius, space } from '@/lib/theme'

type Duration = RadarResponse['duration']
type Feed = 'trending' | 'fresh' | 'vetted' | 'stocks'

const DURATIONS: readonly { label: string; value: Duration }[] = [
  { label: '5m', value: '5m' },
  { label: '1h', value: '1h' },
  { label: '6h', value: '6h' },
  { label: '24h', value: '24h' },
]

const FEEDS: readonly { icon: IconName; label: string; value: Feed; blurb: string }[] = [
  { value: 'trending', label: 'Trending', icon: 'flame', blurb: 'Most-traded Solana pools in the selected window.' },
  {
    value: 'fresh',
    label: 'Just launched',
    icon: 'sparkles',
    blurb: 'Newest pools on Solana. Highest risk — X-Ray before touching.',
  },
  {
    value: 'vetted',
    label: 'Vetted',
    icon: 'shield-checkmark',
    blurb:
      'Trending pools that pass CoinGecko megafilter checks: good GT score, listed on CoinGecko, real socials, $200K+ liquidity.',
  },
  {
    value: 'stocks',
    label: 'Stocks',
    icon: 'business',
    blurb: 'Tokenized equities and ETFs tracked by CoinGecko, tradable on Solana. Line: 7 days. Change: 24 hours.',
  },
]

function changeFor(pool: PoolCard, duration: Duration): number | null {
  return duration === '5m'
    ? pool.change.m5
    : duration === '1h'
      ? pool.change.h1
      : duration === '6h'
        ? pool.change.h6
        : pool.change.h24
}

function SkrCard({ onPress, skr }: { onPress: () => void; skr: SkrSpotlight }) {
  return (
    <Pressable
      accessibilityRole="button"
      onPress={() => {
        haptic.tap()
        onPress()
      }}
      style={({ pressed }) => [pressed && { opacity: 0.8 }]}
    >
      <LinearGradient colors={['#142A3A', '#0D1524']} end={{ x: 1, y: 1 }} start={{ x: 0, y: 0 }} style={styles.skr}>
        <View style={styles.inline}>
          <TokenAvatar size={42} symbol={skr.symbol} uri={skr.imageUrl} />
          <View style={{ flex: 1, minWidth: 0 }}>
            {/* At a large font size the tag moves under the symbol instead of losing its label. */}
            <View style={[styles.inline, { flexWrap: 'wrap', rowGap: 4 }]}>
              <Txt variant="h3">{skr.symbol}</Txt>
              <Tag color={colors.mint} icon="phone-portrait" label="Seeker token" />
            </View>
            <Txt numberOfLines={1} variant="caption">
              {skr.name} · the token of the phone in your hand
            </Txt>
          </View>
          <View style={{ alignItems: 'flex-end' }}>
            <Txt style={{ fontSize: 18, lineHeight: 23 }} variant="number">
              {fmtPrice(skr.priceUsd)}
            </Txt>
            <Txt color={changeColor(skr.change24hPct)} variant="smallStrong">
              {fmtPct(skr.change24hPct)}
            </Txt>
          </View>
        </View>
        {/* Four columns on a 360 dp screen leave each label about 65 dp: short labels on one line keep the values
            in a row. */}
        <View style={styles.skrStats}>
          <SkrStat label="Mkt cap" value={fmtUsd(skr.marketCapUsd)} />
          <SkrStat label="Liquidity" value={fmtUsd(skr.liquidityUsd)} />
          <SkrStat label="24h vol" value={fmtUsd(skr.volume24hUsd)} />
          <SkrStat label="Holders" value={fmtCount(skr.holders)} />
        </View>
      </LinearGradient>
    </Pressable>
  )
}

function SkrStat({ label, value }: { label: string; value: string }) {
  return (
    <View style={styles.skrStat}>
      <Txt adjustsFontSizeToFit minimumFontScale={0.8} numberOfLines={1} variant="label">
        {label}
      </Txt>
      <Txt adjustsFontSizeToFit numberOfLines={1} variant="number">
        {value}
      </Txt>
    </View>
  )
}

function LoadingRows() {
  return (
    <View style={{ gap: 14 }}>
      {Array.from({ length: 6 }, (_, i) => (
        <View key={i} style={styles.inline}>
          <Skeleton height={40} radius={20} width={40} />
          <View style={{ flex: 1, gap: 6 }}>
            <Skeleton height={14} width="45%" />
            <Skeleton height={11} width="70%" />
          </View>
          <Skeleton height={30} width={64} />
        </View>
      ))}
    </View>
  )
}

export default function RadarScreen() {
  const router = useRouter()
  const focused = useScreenFocused()
  const now = useTicker(30_000, focused)
  const [duration, setDuration] = useState<Duration>('1h')
  const [feed, setFeed] = useState<Feed>('trending')
  const [refreshing, setRefreshing] = useState(false)
  const radar = useRadar(duration, focused)
  const data = radar.data
  const meta = FEEDS.find((item) => item.value === feed) ?? FEEDS[0]
  // The feed tabs are wider than a phone: where each tab sits, and how wide the row and its window are.
  const tabs = useRef<ComponentRef<typeof ScrollView>>(null)
  const tabFrames = useRef(new Map<Feed, { width: number; x: number }>())
  const tabRow = useRef({ content: 0, view: 0 })

  function pickFeed(next: Feed) {
    setFeed(next)
    // Bring the picked tab fully into view: centred where the row allows, else flush with its start or end.
    const frame = tabFrames.current.get(next)
    const { content, view } = tabRow.current
    if (!frame || view <= 0) return
    const x = Math.min(Math.max(0, content - view), Math.max(0, frame.x + frame.width / 2 - view / 2))
    tabs.current?.scrollTo({ animated: true, x })
  }

  const openToken = (mint: string) => router.push({ pathname: '/token/[mint]', params: { mint } })

  async function refresh() {
    setRefreshing(true)
    try {
      await radar.refetch()
    } finally {
      setRefreshing(false)
    }
  }

  const pools: PoolCard[] | null = !data
    ? null
    : feed === 'trending'
      ? data.trending
      : feed === 'fresh'
        ? data.fresh
        : feed === 'vetted'
          ? data.vetted
          : null
  const problem = radar.error && !data ? describeError(radar.error) : null

  return (
    <Screen glow={colors.cyan}>
      <TabHeader
        subtitle={
          data ? `Solana on-chain markets · updated ${timeAgo(data.fetchedAt, now)}` : 'Solana on-chain markets, live'
        }
        title="Radar"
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
        {data?.skr ? (
          <SkrCard onPress={() => openToken(data.skr!.mint)} skr={data.skr} />
        ) : !data && !problem ? (
          <Skeleton height={132} radius={radius.lg} />
        ) : null}

        <ScrollView
          contentContainerStyle={{ gap: 8, paddingHorizontal: space.lg }}
          horizontal
          onContentSizeChange={(width) => {
            tabRow.current.content = width
          }}
          onLayout={(event) => {
            tabRow.current.view = event.nativeEvent.layout.width
          }}
          ref={tabs}
          showsHorizontalScrollIndicator={false}
          style={{ marginHorizontal: -space.lg }}
        >
          {FEEDS.map((item) => (
            <View
              key={item.value}
              onLayout={(event) => {
                const { width, x } = event.nativeEvent.layout
                tabFrames.current.set(item.value, { width, x })
              }}
            >
              <Chip
                icon={item.icon}
                label={item.label}
                onPress={() => pickFeed(item.value)}
                selected={feed === item.value}
              />
            </View>
          ))}
        </ScrollView>

        <Card>
          <View style={{ gap: space.md }}>
            <Txt variant="small">{meta.blurb}</Txt>
            {feed === 'trending' ? <Segmented onChange={setDuration} options={DURATIONS} value={duration} /> : null}

            {problem ? (
              <StateView
                actionIcon="refresh"
                actionLabel="Try again"
                icon="cloud-offline"
                message={problem.message}
                onAction={() => void radar.refetch()}
                title={problem.title}
                tone={colors.caution}
              />
            ) : !data ? (
              <LoadingRows />
            ) : feed === 'stocks' ? (
              data.stocks.length === 0 ? (
                <Txt variant="small">CoinGecko returned no tokenized assets right now.</Txt>
              ) : (
                <View>
                  {data.stocks.map((asset, index) => (
                    <View key={asset.id}>
                      {index > 0 ? <Divider /> : null}
                      <RwaRow
                        asset={asset}
                        onPress={() => router.push({ pathname: '/rwa/[id]', params: { id: asset.id } })}
                      />
                    </View>
                  ))}
                </View>
              )
            ) : feed === 'vetted' && isSourceGap(data.vettedState) ? (
              // The API says why the vetted feed is missing; never shown as an empty feed.
              <SourceNotice
                locked="The vetted feed uses CoinGecko's megafilter, which unlocks when the MintLens API runs on the Analyst plan."
                none="CoinGecko returned no vetted pools for this window."
                state={data.vettedState}
                what="The vetted feed"
              />
            ) : pools === null ? (
              // Older API builds say nothing: locked on a plan without the megafilter; on the Analyst plan an
              // empty slot means CoinGecko did not answer this time.
              data.tier === 'analyst' ? (
                <Notice
                  icon="cloud-offline"
                  message="CoinGecko did not answer for this feed this time. Pull down to refresh."
                  tone={colors.caution}
                />
              ) : (
                <Notice
                  icon="lock-closed"
                  message="The vetted feed uses CoinGecko's megafilter, which unlocks when the MintLens API runs on the Analyst plan."
                  tone={colors.violet}
                />
              )
            ) : pools.length === 0 ? (
              <Txt variant="small">Nothing in this feed right now. Pull down to refresh.</Txt>
            ) : (
              <View>
                {pools.map((pool, index) => (
                  <View key={pool.poolAddress}>
                    {index > 0 ? <Divider /> : null}
                    <PoolRow
                      change={changeFor(pool, feed === 'trending' ? duration : '24h')}
                      onPress={() => openToken(pool.token.address)}
                      pool={pool}
                      rank={feed === 'trending' ? index + 1 : undefined}
                    />
                  </View>
                ))}
              </View>
            )}
          </View>
        </Card>

        {data && feed !== 'stocks' ? (
          <View style={styles.legend}>
            {[
              { color: colors.safe, label: 'Deep and seasoned' },
              { color: colors.caution, label: 'Thin or young' },
              { color: colors.danger, label: 'Rug-prone' },
            ].map((item) => (
              <View key={item.label} style={styles.legendItem}>
                <View style={[styles.legendDot, { backgroundColor: item.color }]} />
                <Txt variant="caption">{item.label}</Txt>
              </View>
            ))}
            <View style={styles.legendItem}>
              <Ionicons color={colors.textMuted} name="scan" size={12} />
              <Txt variant="caption">Tap for the full X-Ray</Txt>
            </View>
          </View>
        ) : null}

        <Attribution tier={data?.tier} />
      </ScrollView>
    </Screen>
  )
}

const styles = StyleSheet.create({
  content: { paddingHorizontal: space.lg, paddingBottom: space.xxl, gap: space.lg },
  inline: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  skr: {
    padding: space.lg,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderColor: alpha(colors.mint, 0.35),
    gap: space.md,
  },
  skrStats: { flexDirection: 'row', gap: 8 },
  skrStat: { flex: 1, gap: 3 },
  legend: { flexDirection: 'row', flexWrap: 'wrap', gap: 14, justifyContent: 'center' },
  legendItem: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  legendDot: { width: 8, height: 8, borderRadius: 4 },
})
