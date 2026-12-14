import Ionicons from '@expo/vector-icons/Ionicons'
import { Pressable, StyleSheet, View } from 'react-native'

import { Sparkline } from '@/components/charts'
import { TokenAvatar } from '@/components/token-avatar'
import { Tag, Txt } from '@/components/ui'
import { VerdictBadge } from '@/components/verdict'
import type { PoolCard, RwaCard, SearchHit } from '@/lib/api/contract'
import { fmtAge, fmtPct, fmtPrice, fmtUsd, shortAddress, timeAgo } from '@/lib/format'
import { haptic } from '@/lib/haptics'
import type { ScanRecord } from '@/lib/storage'
import { alpha, changeColor, colors, quickRiskColor, radius, space } from '@/lib/theme'

function RowShell({
  children,
  onLongPress,
  onPress,
}: {
  children: React.ReactNode
  onLongPress?: () => void
  onPress: () => void
}) {
  return (
    <Pressable
      accessibilityRole="button"
      onLongPress={onLongPress}
      onPress={() => {
        haptic.tap()
        onPress()
      }}
      style={({ pressed }) => [styles.row, pressed && { opacity: 0.7 }]}
    >
      {children}
    </Pressable>
  )
}

/** A token you scanned before, with the verdict it got. */
export function ScanRow({
  now,
  onLongPress,
  onPress,
  scan,
}: {
  now: number
  onLongPress?: () => void
  onPress: () => void
  scan: ScanRecord
}) {
  return (
    <RowShell onLongPress={onLongPress} onPress={onPress}>
      <TokenAvatar size={40} symbol={scan.symbol} uri={scan.imageUrl} />
      <View style={styles.main}>
        <Txt numberOfLines={1} variant="bodyStrong">
          {scan.symbol}
        </Txt>
        <Txt numberOfLines={1} variant="caption">
          {[
            shortAddress(scan.mint, 4),
            scan.verified === true ? 'Listed' : scan.verified === false ? 'Unlisted' : null,
            scan.name,
            timeAgo(scan.at, now),
          ]
            .filter(Boolean)
            .join(' · ')}
        </Txt>
      </View>
      <VerdictBadge score={scan.score} size="sm" verdict={scan.verdict} />
      <Ionicons color={colors.textFaint} name="chevron-forward" size={16} />
    </RowShell>
  )
}

export function SearchRow({ hit, onPress }: { hit: SearchHit; onPress: () => void }) {
  // Look-alike tokens copy a real token's ticker, name and artwork; a CoinGecko listing is what tells the real one
  // apart. Unlisted hits carry no liquidity figure (one pool's reserve would overstate it). Older API builds say
  // neither, and those rows stay as they were. The figure is the top pool's size (its reserve, both sides), labelled
  // "pool" so it is not read as the token's liquidity across all pools, which the X-Ray shows.
  const verified = hit.verified
  return (
    <RowShell onPress={onPress}>
      <TokenAvatar size={38} symbol={hit.symbol} uri={hit.imageUrl} />
      <View style={styles.main}>
        <View style={styles.title}>
          <Txt numberOfLines={1} style={{ flexShrink: 1 }} variant="bodyStrong">
            {hit.symbol}
          </Txt>
          {verified === true ? <Tag color={colors.cyan} icon="ribbon" label="CoinGecko listed" /> : null}
          {verified === false ? <Tag color={colors.caution} icon="alert-circle" label="Unlisted" /> : null}
        </View>
        <Txt numberOfLines={1} variant="caption">
          {shortAddress(hit.mint, 4)} · {hit.name}
          {hit.dex ? ` · ${hit.dex}` : ''}
          {hit.liquidityUsd !== null && verified !== false ? ` · pool ${fmtUsd(hit.liquidityUsd)}` : ''}
        </Txt>
      </View>
      <View style={styles.right}>
        <Txt variant="number">{fmtPrice(hit.priceUsd)}</Txt>
        <Txt color={changeColor(hit.change24hPct)} variant="caption">
          {fmtPct(hit.change24hPct)}
        </Txt>
      </View>
    </RowShell>
  )
}

/** A pool from the radar with a quick, liquidity-and-age based risk hint. */
export function PoolRow({
  change,
  onPress,
  pool,
  rank,
}: {
  change: number | null
  onPress: () => void
  pool: PoolCard
  rank?: number
}) {
  const risk = quickRiskColor(pool.quickRisk.level)
  return (
    <RowShell onPress={onPress}>
      {rank !== undefined ? (
        <Txt style={{ width: 20, textAlign: 'center' }} variant="caption">
          {rank}
        </Txt>
      ) : null}
      <View>
        <TokenAvatar size={40} symbol={pool.token.symbol} uri={pool.token.imageUrl} />
        <View style={[styles.riskDot, { backgroundColor: risk }]} />
      </View>
      <View style={styles.main}>
        <Txt numberOfLines={1} variant="bodyStrong">
          {pool.token.symbol}
          <Txt variant="caption">
            {'  '}/{pool.quoteSymbol ?? '—'}
          </Txt>
        </Txt>
        <Txt adjustsFontSizeToFit minimumFontScale={0.82} numberOfLines={1} variant="caption">
          {fmtAge(pool.ageHours)} · {fmtUsd(pool.liquidityUsd)} liq · {fmtUsd(pool.volume24hUsd)} vol
        </Txt>
        {/* Risk reasons get a second line rather than lose their ends next to a wide price. */}
        {pool.quickRisk.reasons.length > 0 ? (
          <Txt color={risk} numberOfLines={2} variant="caption">
            {pool.quickRisk.reasons.slice(0, 2).join(' · ')}
          </Txt>
        ) : null}
      </View>
      <View style={styles.right}>
        <Txt variant="number">{fmtPrice(pool.priceUsd)}</Txt>
        <View style={[styles.changePill, { backgroundColor: alpha(changeColor(change), 0.13) }]}>
          <Txt color={changeColor(change)} variant="smallStrong">
            {fmtPct(change)}
          </Txt>
        </View>
      </View>
    </RowShell>
  )
}

const ASSET_LABEL: Record<RwaCard['assetType'], string> = { stock: 'Stock', etf: 'ETF', commodity: 'Commodity' }

export function RwaRow({ asset, onPress }: { asset: RwaCard; onPress: () => void }) {
  return (
    <RowShell onPress={onPress}>
      <TokenAvatar size={40} symbol={asset.symbol} uri={asset.imageUrl} />
      <View style={styles.main}>
        <Txt numberOfLines={1} variant="bodyStrong">
          {asset.symbol}
        </Txt>
        <Txt numberOfLines={1} variant="caption">
          {asset.name} · {ASSET_LABEL[asset.assetType]}
        </Txt>
      </View>
      <Sparkline data={asset.sparkline} height={30} width={64} />
      <View style={styles.right}>
        <Txt variant="number">{fmtPrice(asset.priceUsd)}</Txt>
        <Txt color={changeColor(asset.change24hPct)} variant="caption">
          {fmtPct(asset.change24hPct)}
        </Txt>
      </View>
    </RowShell>
  )
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', gap: space.md, paddingVertical: 10 },
  main: { flex: 1, minWidth: 0, gap: 1 },
  title: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  right: { alignItems: 'flex-end', gap: 2 },
  riskDot: {
    position: 'absolute',
    right: -2,
    bottom: -2,
    width: 13,
    height: 13,
    borderRadius: 7,
    borderWidth: 2,
    borderColor: colors.card,
  },
  changePill: { paddingHorizontal: 7, paddingVertical: 2, borderRadius: radius.xs },
})
