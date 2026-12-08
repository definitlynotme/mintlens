import Ionicons from '@expo/vector-icons/Ionicons'
import { useQuery } from '@tanstack/react-query'
import * as Linking from 'expo-linking'
import { useLocalSearchParams, useRouter } from 'expo-router'
import { useState } from 'react'
import { ActivityIndicator, KeyboardAvoidingView, ScrollView, StyleSheet, Switch, TextInput, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import { AttributionLine } from '@/components/attribution'
import { Screen, ScreenHeader } from '@/components/screen'
import { TokenAvatar } from '@/components/token-avatar'
import { Button, Card, Chip, Notice, Segmented, Txt } from '@/components/ui'
import { VerdictBadge } from '@/components/verdict'
import { useAppCluster } from '@/features/cluster/data-access/cluster-provider'
import { useWalletSession } from '@/features/wallet/data-access/use-wallet-session'
import { explorerTxUrl } from '@/features/wallet/util/execute-stamp'
import { executeSwap } from '@/features/wallet/util/execute-swap'
import { api } from '@/lib/api/client'
import { useWalletAudit, useXRay } from '@/lib/api/hooks'
import { USDC_MINT, WSOL_MINT } from '@/lib/config'
import { describeError, isUserCancel } from '@/lib/errors'
import { fmtAmount, fmtUsd, fromBaseUnits, shortAddress, toBaseUnits } from '@/lib/format'
import { haptic } from '@/lib/haptics'
import { useDebounced } from '@/lib/hooks'
import { alpha, colors, font, radius, space, verdictColor } from '@/lib/theme'

type Side = 'buy' | 'sell'
type Major = 'SOL' | 'USDC'

const MAJORS: Record<Major, { decimals: number; mint: string; presets: string[]; symbol: Major }> = {
  SOL: { symbol: 'SOL', mint: WSOL_MINT, decimals: 9, presets: ['0.05', '0.1', '0.5', '1'] },
  USDC: { symbol: 'USDC', mint: USDC_MINT, decimals: 6, presets: ['5', '25', '100', '250'] },
}

function Line({ label, tone, value }: { label: string; tone?: string; value: string }) {
  return (
    <View style={styles.line}>
      <Txt variant="small">{label}</Txt>
      <Txt color={tone} numberOfLines={1} style={{ flexShrink: 1, textAlign: 'right' }} variant="smallStrong">
        {value}
      </Txt>
    </View>
  )
}

export default function SwapScreen() {
  const router = useRouter()
  const insets = useSafeAreaInsets()
  const params = useLocalSearchParams<{ mint: string }>()
  const mint = (Array.isArray(params.mint) ? params.mint[0] : params.mint) ?? ''
  const xray = useXRay(mint)
  const session = useWalletSession()
  const { client, cluster, setCluster } = useAppCluster()
  const audit = useWalletAudit(session.address)

  const [side, setSide] = useState<Side>('buy')
  const [major, setMajor] = useState<Major>('SOL')
  const [amount, setAmount] = useState('0.1')
  const [override, setOverride] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [signature, setSignature] = useState<string | null>(null)

  const token = xray.data?.token
  const tokenDecimals = token?.decimals ?? null
  const symbol = token?.symbol ?? shortAddress(mint, 4)
  const other = MAJORS[major]
  const input =
    side === 'buy'
      ? { mint: other.mint, decimals: other.decimals as number | null, symbol: other.symbol as string }
      : { mint, decimals: tokenDecimals, symbol }
  const output =
    side === 'buy'
      ? { mint, decimals: tokenDecimals, symbol }
      : { mint: other.mint, decimals: other.decimals as number | null, symbol: other.symbol as string }
  const held = audit.data?.holdings.find((holding) => holding.mint === mint)?.balance ?? null

  const settled = useDebounced(amount, 450)
  const baseAmount = input.decimals !== null ? toBaseUnits(settled, input.decimals) : null

  const quote = useQuery({
    enabled: baseAmount !== null && mint.length > 0,
    queryFn: ({ signal }) =>
      api.swapQuote({ inputMint: input.mint, outputMint: output.mint, amount: baseAmount as string }, signal),
    queryKey: ['swap-quote', input.mint, output.mint, baseAmount],
    refetchInterval: 20_000,
    retry: false,
    staleTime: 8_000,
  })

  const data = quote.data
  const guard = data?.guard
  const onMainnet = cluster.id === 'solana:mainnet'
  const received = data && output.decimals !== null ? fromBaseUnits(data.outAmount, output.decimals) : null
  const minimum = data && output.decimals !== null ? fromBaseUnits(data.minOutAmount, output.decimals) : null
  const tone = guard ? verdictColor(guard.verdict) : colors.textSecondary
  const canSwap = Boolean(data && guard && !guard.blocked && (!guard.requiresOverride || override) && onMainnet)

  function changeSide(next: Side) {
    setSide(next)
    setOverride(false)
    setError(null)
    setAmount(next === 'buy' ? MAJORS[major].presets[1] : held ? String(Number((held / 2).toPrecision(6))) : '')
  }

  function changeMajor(next: Major) {
    setMajor(next)
    if (side === 'buy') setAmount(MAJORS[next].presets[1])
  }

  async function swap() {
    if (!data) return
    setBusy(true)
    setError(null)
    try {
      const walletAddress = session.address ?? (await session.connect()).address
      const sent = await executeSwap({ client, override, quote: data, wallet: session.wallet, walletAddress })
      haptic.success()
      setSignature(sent)
    } catch (failure) {
      if (!isUserCancel(failure)) haptic.error()
      setError(describeError(failure).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Screen glow={tone}>
      <ScreenHeader subtitle="Routed by Jupiter · signed in your wallet" title={`Guarded swap · ${symbol}`} />
      <KeyboardAvoidingView behavior="padding" style={{ flex: 1 }}>
        <ScrollView
          contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + space.xxl }]}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
        >
          {signature ? (
            <Card style={styles.receipt} tone={colors.mint}>
              <Ionicons color={colors.mint} name="checkmark-circle" size={44} />
              <Txt variant="h2">Swap sent</Txt>
              <Txt style={{ textAlign: 'center' }} variant="small">
                Your wallet submitted the transaction. It can take a few seconds to confirm.
              </Txt>
              <Txt variant="mono">{shortAddress(signature, 10)}</Txt>
              <Button
                full
                icon="open-outline"
                label="View on Solana Explorer"
                onPress={() => Linking.openURL(explorerTxUrl(signature, 'mainnet')).catch(() => undefined)}
                variant="secondary"
              />
              <Button full label="Done" onPress={() => router.back()} />
            </Card>
          ) : (
            <>
              <Segmented
                onChange={changeSide}
                options={[
                  { label: `Buy ${symbol}`, value: 'buy' },
                  { label: `Sell ${symbol}`, value: 'sell' },
                ]}
                value={side}
              />

              <Card style={{ gap: space.md }}>
                <View style={styles.inline}>
                  <Txt style={{ flex: 1 }} variant="label">
                    You pay
                  </Txt>
                  {side === 'sell' && held !== null ? <Txt variant="caption">Balance {fmtAmount(held)}</Txt> : null}
                </View>
                <View style={styles.amountRow}>
                  <TextInput
                    inputMode="decimal"
                    keyboardType="decimal-pad"
                    onChangeText={(value) => setAmount(value.replace(',', '.').replace(/[^0-9.]/g, ''))}
                    placeholder="0"
                    placeholderTextColor={colors.textFaint}
                    selectionColor={colors.mint}
                    style={styles.amount}
                    value={amount}
                  />
                  <Txt variant="h2">{input.symbol}</Txt>
                </View>
                {side === 'buy' ? (
                  <View style={styles.wrap}>
                    {other.presets.map((preset) => (
                      <Chip
                        key={preset}
                        label={`${preset} ${other.symbol}`}
                        onPress={() => setAmount(preset)}
                        selected={amount === preset}
                      />
                    ))}
                  </View>
                ) : held !== null && held > 0 ? (
                  <View style={styles.wrap}>
                    {[0.25, 0.5, 1].map((share) => (
                      <Chip
                        key={share}
                        label={share === 1 ? 'Max' : `${share * 100}%`}
                        onPress={() => setAmount(String(Number((held * share).toPrecision(8))))}
                      />
                    ))}
                  </View>
                ) : null}
                <Segmented
                  onChange={changeMajor}
                  options={[
                    { label: side === 'buy' ? 'Pay with SOL' : 'Receive SOL', value: 'SOL' },
                    { label: side === 'buy' ? 'Pay with USDC' : 'Receive USDC', value: 'USDC' },
                  ]}
                  value={major}
                />
              </Card>

              <Card style={{ gap: space.md }}>
                <View style={styles.inline}>
                  <TokenAvatar size={36} symbol={output.symbol} uri={side === 'buy' ? token?.imageUrl : null} />
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <Txt variant="label">You receive (estimated)</Txt>
                    <Txt numberOfLines={1} style={styles.receive}>
                      {received !== null ? `${fmtAmount(received)} ${output.symbol}` : '—'}
                    </Txt>
                  </View>
                  {quote.isFetching ? <ActivityIndicator color={colors.mint} size="small" /> : null}
                </View>
                {data ? (
                  <View>
                    <Line label="Value" value={`${fmtUsd(data.inUsd)} → ${fmtUsd(data.outUsd)}`} />
                    <Line
                      label="Minimum after slippage"
                      value={minimum !== null ? `${fmtAmount(minimum)} ${output.symbol}` : '—'}
                    />
                    <Line label="Route" value={data.route.length > 0 ? data.route.join(' → ') : 'Jupiter'} />
                  </View>
                ) : quote.isError ? (
                  <Notice icon="alert-circle" message={describeError(quote.error).message} tone={colors.caution} />
                ) : baseAmount === null ? (
                  <Txt variant="small">
                    {tokenDecimals === null && side === 'sell'
                      ? 'Loading token details…'
                      : 'Enter an amount to get a quote.'}
                  </Txt>
                ) : (
                  <Txt variant="small">Fetching the best route…</Txt>
                )}
              </Card>

              {guard ? (
                <Card style={{ gap: space.md }} tone={tone}>
                  <View style={styles.inline}>
                    <Ionicons
                      color={tone}
                      name={guard.blocked ? 'hand-left' : guard.requiresOverride ? 'warning' : 'shield-checkmark'}
                      size={22}
                    />
                    <Txt style={{ flex: 1 }} variant="h3">
                      {guard.blocked
                        ? 'Swap blocked'
                        : guard.requiresOverride
                          ? 'Risk check: stop and read'
                          : 'Risk check passed'}
                    </Txt>
                    <VerdictBadge score={guard.score} size="sm" verdict={guard.verdict} />
                  </View>
                  <View>
                    <Line
                      label="Price impact"
                      tone={guard.priceImpactPct !== null && guard.priceImpactPct >= 3 ? colors.danger : undefined}
                      value={guard.priceImpactPct === null ? '—' : `${guard.priceImpactPct.toFixed(2)}%`}
                    />
                    <Line
                      label="Your trade vs pool liquidity"
                      tone={
                        guard.liquiditySharePct === null || guard.liquiditySharePct < 5
                          ? undefined
                          : guard.liquiditySharePct >= 100
                            ? colors.danger
                            : colors.caution
                      }
                      value={
                        guard.liquiditySharePct === null
                          ? '—'
                          : guard.liquiditySharePct >= 100
                            ? 'more than the whole pool'
                            : guard.liquiditySharePct < 0.01
                              ? 'under 0.01%'
                              : `${guard.liquiditySharePct.toFixed(2)}%`
                      }
                    />
                    <Line
                      label="Slippage tolerance"
                      value={`${(guard.slippageBps / 100).toFixed(guard.slippageBps % 100 === 0 ? 0 : 1)}% (set from pool depth)`}
                    />
                  </View>
                  {guard.warnings.map((warning) => (
                    <View key={warning} style={styles.warning}>
                      <View style={[styles.warningDot, { backgroundColor: tone }]} />
                      <Txt color={colors.text} style={{ flex: 1 }} variant="small">
                        {warning}
                      </Txt>
                    </View>
                  ))}
                  {guard.requiresOverride && !guard.blocked ? (
                    <View style={styles.override}>
                      <Txt style={{ flex: 1 }} variant="smallStrong">
                        I read the warnings and want to swap anyway
                      </Txt>
                      <Switch
                        onValueChange={(value) => {
                          haptic.warning()
                          setOverride(value)
                        }}
                        thumbColor={override ? colors.danger : colors.textMuted}
                        trackColor={{ false: colors.cardAlt, true: alpha(colors.danger, 0.4) }}
                        value={override}
                      />
                    </View>
                  ) : null}
                  <Button
                    label="Open the full X-Ray"
                    onPress={() => router.push({ pathname: '/token/[mint]', params: { mint } })}
                    size="sm"
                    variant="ghost"
                  />
                </Card>
              ) : null}

              {!onMainnet ? (
                <Notice
                  actionLabel="Switch"
                  icon="git-branch"
                  message="Swaps settle on Solana mainnet. The app is on devnet."
                  onAction={() => setCluster('solana:mainnet')}
                  tone={colors.info}
                />
              ) : null}
              {error ? <Notice icon="alert-circle" message={error} tone={colors.danger} /> : null}

              <Button
                disabled={!canSwap}
                full
                icon={guard?.blocked ? 'hand-left' : 'swap-horizontal'}
                label={
                  guard?.blocked
                    ? 'Blocked by the risk guard'
                    : session.isConnected
                      ? 'Review in wallet'
                      : 'Connect wallet & review'
                }
                loading={busy}
                onPress={swap}
                size="lg"
                variant={guard?.requiresOverride ? 'danger' : 'primary'}
              />
              <Txt style={{ textAlign: 'center' }} variant="caption">
                MintLens takes no fee and never holds funds. You approve the exact transaction in your own wallet.
              </Txt>
              <AttributionLine />
            </>
          )}
        </ScrollView>
      </KeyboardAvoidingView>
    </Screen>
  )
}

const styles = StyleSheet.create({
  content: { paddingHorizontal: space.lg, paddingTop: space.xs, gap: space.lg },
  inline: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  wrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  amountRow: { flexDirection: 'row', alignItems: 'center', gap: space.md },
  amount: { flex: 1, color: colors.text, fontFamily: font.bold, fontSize: 34, paddingVertical: 0 },
  receive: { color: colors.text, fontFamily: font.bold, fontSize: 22, lineHeight: 28 },
  line: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: space.md,
    paddingVertical: 6,
  },
  warning: { flexDirection: 'row', alignItems: 'flex-start', gap: 8 },
  warningDot: { width: 6, height: 6, borderRadius: 3, marginTop: 7 },
  override: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.md,
    padding: 12,
    borderRadius: radius.md,
    backgroundColor: alpha(colors.danger, 0.08),
    borderWidth: 1,
    borderColor: alpha(colors.danger, 0.3),
  },
  receipt: { alignItems: 'center', gap: space.md, paddingVertical: space.xl },
})
