import Ionicons from '@expo/vector-icons/Ionicons'
import { useQuery } from '@tanstack/react-query'
import { useRouter } from 'expo-router'
import { ActivityIndicator, Pressable, StyleSheet, View } from 'react-native'

import { Card, Divider, SectionHeader, Tag, Txt, type IconName } from '@/components/ui'
import { ApiError, api } from '@/lib/api/client'
import type { LookalikeCheck, LookalikeStatus, LpEvidence, LpExitCheck, LpExitStatus } from '@/lib/api/contract'
import { fmtAge, fmtUsd, shortAddress } from '@/lib/format'
import { haptic } from '@/lib/haptics'
import { colors, radius, space } from '@/lib/theme'

/**
 * Two checks shown beside the verdict and never scored: can the main pool's liquidity be pulled in one transaction,
 * and which other Solana tokens share the ticker. Every line names where it was read; what could not be read says
 * "not checked".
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

export function ExtraChecksSection({ mint }: { mint: string }) {
  const query = useXRayExtra(mint)
  const data = query.data
  return (
    <Card>
      <SectionHeader hint="Shown beside the verdict. Not part of the score." title="Exit and lookalikes" />
      {data ? (
        <View style={{ gap: space.md }}>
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
          <Txt variant="small">Reading the pool on chain and searching for same-ticker tokens…</Txt>
        </View>
      )}
    </Card>
  )
}

const styles = StyleSheet.create({
  rowHead: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  status: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  evidence: { flexDirection: 'row', alignItems: 'flex-start', gap: 6, paddingLeft: 2 },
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
