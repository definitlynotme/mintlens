import Ionicons from '@expo/vector-icons/Ionicons'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import * as Linking from 'expo-linking'
import { useLocalSearchParams, useRouter } from 'expo-router'
import { useEffect, useRef, useState, type ComponentRef } from 'react'
import {
  ActivityIndicator,
  Keyboard,
  KeyboardAvoidingView,
  Pressable,
  ScrollView,
  StyleSheet,
  TextInput,
  View,
} from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { address as toAddress } from '@solana/kit'

import { AttributionLine } from '@/components/attribution'
import { Screen, ScreenHeader } from '@/components/screen'
import { TokenAvatar } from '@/components/token-avatar'
import { Button, Card, Chip, Notice, Segmented, Tag, Txt, type IconName } from '@/components/ui'
import { VerdictBadge } from '@/components/verdict'
import { useAppCluster } from '@/features/cluster/data-access/cluster-provider'
import type { SolanaClient } from '@/features/cluster/data-access/create-solana-client'
import { useHasSeekerGenesisToken } from '@/features/wallet/data-access/use-has-seeker-genesis-token'
import { $seekerConnectFailure } from '@/features/wallet/data-access/seeker-connect'
import { useWalletSession } from '@/features/wallet/data-access/use-wallet-session'
import { explorerTxUrl } from '@/features/wallet/util/execute-stamp'
import {
  executeSwap,
  findSwapShortfall,
  followSwap,
  type SentSwap,
  type SwapOutcome,
} from '@/features/wallet/util/execute-swap'
import {
  createConfirmation,
  describeSwapAsset,
  isConfirmationValid,
  isNoRouteQuoteError,
  isSameTickerSwap,
  planListedSwitch,
  reconcileConfirmation,
  resolveActiveQuote,
  resolveSwapCta,
  validateSwapBeforeBuild,
  type ActiveQuoteResult,
  type BalanceCheckStatus,
  type ConfirmedSwapTerms,
  type LiveSwapIntent,
} from '@/features/swap/quote-state'
import { useXRayExtra } from '@/features/xray/extra-checks'
import { api, ApiError } from '@/lib/api/client'
import type { SwapQuoteResponse } from '@/lib/api/contract'
import { useWalletAudit, useXRay } from '@/lib/api/hooks'
import { SKR_MINT, USDC_MINT, WSOL_MINT } from '@/lib/config'
import { describeError, isUserCancel, isWalletSessionClosed, isWalletTimeout, type Problem } from '@/lib/errors'
import {
  floorDecimal,
  fmtAmount,
  fmtBps,
  fmtShare,
  fmtUsd,
  fromBaseUnits,
  shortAddress,
  toBaseUnits,
} from '@/lib/format'
import { haptic } from '@/lib/haptics'
import { useDebounced, useTicker } from '@/lib/hooks'
import { APP_SETTINGS_LABEL, openAppSettings } from '@/lib/notify'
import { alpha, colors, font, radius, space, verdictColor } from '@/lib/theme'

type Side = 'buy' | 'sell'
type Major = 'SOL' | 'USDC' | 'SKR'

/** What a swap pays with (buy) or receives (sell). SKR is the Seeker token: preselected for Seeker Genesis holders. */
const MAJORS: Record<Major, { decimals: number; mint: string; presets: string[]; symbol: Major }> = {
  SOL: { symbol: 'SOL', mint: WSOL_MINT, decimals: 9, presets: ['0.05', '0.1', '0.5', '1'] },
  USDC: { symbol: 'USDC', mint: USDC_MINT, decimals: 6, presets: ['5', '25', '100', '250'] },
  SKR: { symbol: 'SKR', mint: SKR_MINT, decimals: 6, presets: ['500', '1000', '2500', '5000'] },
}

const first = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value) ?? ''

/** The pay-with token a deep link names (`out=<mint>` from a Watchdog alert's Exit to USDC). */
function majorFromMint(mint: string): Major | null {
  const found = (Object.keys(MAJORS) as Major[]).find((key) => MAJORS[key].mint === mint)
  return found ?? null
}

/** The whole balance, rounded down to the token's decimals, so "Max" never asks for more than the wallet holds. */
function maxAmount(held: number | null, decimals: number | null): string | null {
  return floorDecimal(held, decimals)
}

/** Reads the existing Seeker Genesis Token hook for a connected wallet; renders nothing. */
function SeekerGenesisProbe({ address, onHolder }: { address: string; onHolder: (holder: boolean) => void }) {
  const sgt = useHasSeekerGenesisToken(toAddress(address))
  const holder = sgt.data === true
  useEffect(() => {
    onHolder(holder)
  }, [holder, onHolder])
  return null
}

/**
 * Mirrors `MAJORS` in the API's swap.ts: a trade made only of these tokens gets no rug check, so its guard has no
 * score of its own (the API sends a fixed LOW RISK 100, no pool share and a default slippage).
 */
const UNCHECKED_MINTS: ReadonlySet<string> = new Set([
  WSOL_MINT,
  USDC_MINT,
  'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', // USDT
])

/** What the wallet sent, followed until Solana confirms or rejects it (`outcome` null = still waiting). */
function SwapReceipt({
  onDone,
  onRetry,
  outcome,
  signature,
}: {
  onDone: () => void
  onRetry: () => void
  outcome: SwapOutcome | null
  signature: string
}) {
  const view: { body: string; icon: IconName | null; title: string; tone: string } =
    outcome === null
      ? {
          body: 'Your wallet sent the transaction. Waiting for Solana to confirm it, which usually takes a few seconds.',
          icon: null,
          title: 'Sending swap…',
          tone: colors.mint,
        }
      : outcome.status === 'confirmed'
        ? {
            body: 'Solana confirmed the swap on mainnet.',
            icon: 'checkmark-circle',
            title: 'Swap confirmed',
            tone: colors.mint,
          }
        : outcome.status === 'failed'
          ? { body: outcome.reason, icon: 'close-circle', title: 'Swap failed', tone: colors.danger }
          : {
              body: 'Solana has not confirmed the swap yet. Check Solana Explorer before you try again: it may still land.',
              icon: 'time',
              title: 'Still confirming',
              tone: colors.caution,
            }
  return (
    <Card style={styles.receipt} tone={view.tone}>
      {view.icon ? (
        <Ionicons color={view.tone} name={view.icon} size={44} />
      ) : (
        <ActivityIndicator color={colors.mint} size="large" />
      )}
      <Txt variant="h2">{view.title}</Txt>
      <Txt style={{ textAlign: 'center' }} variant="small">
        {view.body}
      </Txt>
      <Txt variant="mono">{shortAddress(signature, 10)}</Txt>
      <Button
        full
        icon="open-outline"
        label="View on Solana Explorer"
        onPress={() => Linking.openURL(explorerTxUrl(signature, 'mainnet')).catch(() => undefined)}
        variant="secondary"
      />
      {outcome?.status === 'failed' ? (
        <Button full icon="refresh" label="Get a fresh quote" onPress={onRetry} variant="secondary" />
      ) : null}
      <Button full label="Done" onPress={onDone} />
    </Card>
  )
}

/**
 * The route's price against CoinGecko's on-chain price, as the API's guard measured it: positive is worse (paying
 * more on a buy, receiving less on a sell). From 2% the guard warns, from 5% it needs the override.
 */
function fairPriceText(premiumPct: number | null | undefined, side: Side): string {
  if (premiumPct == null) return 'not available'
  const size = Math.round(Math.abs(premiumPct) * 10) / 10
  if (size < 0.1) return 'matches'
  if (premiumPct < 0) return `${size}% better`
  return side === 'buy' ? `${size}% above` : `${size}% below`
}

function Line({ label, tone, value }: { label: string; tone?: string; value: string }) {
  return (
    <View style={styles.line}>
      {/* When a row runs out of room the label wraps first; a long value (a route) takes at most 60% of the row
          and two lines before it ellipsizes. `flex: 1`, not `flexShrink`: Android measures a shrunk label's height
          for one line and clips the second. */}
      <Txt style={{ flex: 1 }} variant="small">
        {label}
      </Txt>
      <Txt color={tone} numberOfLines={2} style={{ maxWidth: '60%', textAlign: 'right' }} variant="smallStrong">
        {value}
      </Txt>
    </View>
  )
}

export default function SwapScreen() {
  const router = useRouter()
  const insets = useSafeAreaInsets()
  const queryClient = useQueryClient()
  // From a Watchdog alert's "Exit to USDC": side=sell&amount=max&out=<USDC mint>&from=alert.
  // From "Switch to listed": side=<side>&out=<majorMint>&amount=<amount>&preserveAmount=1.
  // Nothing is signed until the user reviews the guarded quote and approves it in the wallet.
  const params = useLocalSearchParams<{
    amount?: string
    from?: string
    mint: string
    out?: string
    preserveAmount?: string
    side?: string
  }>()
  const mint = first(params.mint)
  const fromAlert = first(params.from) === 'alert'
  const rawParamAmount = first(params.amount)
  const wantsMax = rawParamAmount === 'max'
  const preserveAmount = first(params.preserveAmount) === '1'
  const linkedMajor = majorFromMint(first(params.out))
  const initialSide: Side = first(params.side) === 'sell' ? 'sell' : 'buy'
  const initialTypedAmount: string | null = wantsMax
    ? null
    : preserveAmount
      ? rawParamAmount === 'max'
        ? ''
        : rawParamAmount
      : rawParamAmount && rawParamAmount !== 'max'
        ? rawParamAmount
        : null
  const routeKey = `${mint}|${initialSide}|${first(params.out)}|${rawParamAmount}|${preserveAmount ? '1' : '0'}`

  const xray = useXRay(mint)
  const extra = useXRayExtra(mint || null)
  const session = useWalletSession()
  const { client, cluster, setCluster } = useAppCluster()
  const audit = useWalletAudit(session.address)

  const [appliedRoute, setAppliedRoute] = useState(routeKey)
  const [side, setSide] = useState<Side>(initialSide)
  // Null until the user (or a deep link / listed switch) picks: then Seeker Genesis holders default to SKR, else SOL.
  const [chosenMajor, setChosenMajor] = useState<Major | null>(linkedMajor)
  const [sgtHolder, setSgtHolder] = useState(false)
  // Null until the user types, taps a preset, or switches token: otherwise follows defaults (preset, or Max from alert).
  const [typedAmount, setTypedAmount] = useState<string | null>(initialTypedAmount)
  // Matches `amount` when set by a preset/action so chip taps skip debounce lag while typing still debounces.
  const [immediateAmount, setImmediateAmount] = useState<string | null>(initialTypedAmount)
  const [switchClearedNotice, setSwitchClearedNotice] = useState(preserveAmount && initialTypedAmount === '')
  // Risk confirmation bound to pair, side, base-unit amount, risk terms, and minimum output.
  const [confirmed, setConfirmed] = useState<ConfirmedSwapTerms | null>(null)
  const [revokedByRefresh, setRevokedByRefresh] = useState(false)
  const [busy, setBusy] = useState(false)
  const [checkingFunds, setCheckingFunds] = useState(false)
  const [balanceUnknown, setBalanceUnknown] = useState(false)
  const [balanceNotice, setBalanceNotice] = useState<string | null>(null)
  const [error, setError] = useState<Problem | null>(null)
  // The swap (by its funds key) whose quote was refused as stale and fetched again.
  const [requoted, setRequoted] = useState<string | null>(null)
  const [sent, setSent] = useState<(SentSwap & { client: SolanaClient }) | null>(null)
  const [outcome, setOutcome] = useState<SwapOutcome | null>(null)
  // An open keyboard covers the system navigation bar, so the bottom bar then needs no room for it.
  const [keyboardUp, setKeyboardUp] = useState(false)
  // Where the "I read the warnings" row sits in the scrolling content, and the content's and window's heights.
  const scroller = useRef<ComponentRef<typeof ScrollView>>(null)
  const amountInput = useRef<ComponentRef<typeof TextInput>>(null)
  const overrideSpot = useRef({ card: 0, height: 0, row: 0 })
  const scrollBox = useRef({ content: 0, view: 0 })
  const now = useTicker(5_000, !sent)

  // Synchronize route parameters when Expo Router updates `/swap` in place (e.g. "Switch to listed").
  if (routeKey !== appliedRoute) {
    setAppliedRoute(routeKey)
    setSide(initialSide)
    setChosenMajor(linkedMajor)
    setTypedAmount(initialTypedAmount)
    setImmediateAmount(initialTypedAmount)
    setConfirmed(null)
    setRevokedByRefresh(false)
    setBalanceUnknown(false)
    setBalanceNotice(null)
    setError(null)
    setRequoted(null)
    setSwitchClearedNotice(preserveAmount && initialTypedAmount === '')
  }

  const token = xray.data?.token
  const tokenDecimals = token?.decimals ?? null
  const symbol = token?.symbol ?? shortAddress(mint, 4)
  // SKR cannot pay for SKR itself.
  const majorChoices = (Object.keys(MAJORS) as Major[]).filter((key) => MAJORS[key].mint !== mint)
  const sgtDefault = sgtHolder && side === 'buy' && majorChoices.includes('SKR')
  const major: Major = chosenMajor && majorChoices.includes(chosenMajor) ? chosenMajor : sgtDefault ? 'SKR' : 'SOL'
  const other = MAJORS[major]
  const input =
    side === 'buy'
      ? { mint: other.mint, decimals: other.decimals as number | null, symbol: other.symbol as string }
      : { mint, decimals: tokenDecimals, symbol }
  const output =
    side === 'buy'
      ? { mint, decimals: tokenDecimals, symbol }
      : { mint: other.mint, decimals: other.decimals as number | null, symbol: other.symbol as string }
  const tokenListed = token ? token.verified : null
  const inputIdentity = describeSwapAsset({
    mint: input.mint,
    symbol: input.symbol,
    shortMint: shortAddress(input.mint, 4),
    listed: side === 'buy' ? true : tokenListed,
  })
  const outputIdentity = describeSwapAsset({
    mint: output.mint,
    symbol: output.symbol,
    shortMint: shortAddress(output.mint, 4),
    listed: side === 'buy' ? tokenListed : true,
  })
  const sameTickerPair = isSameTickerSwap(inputIdentity, outputIdentity)
  const identityTone = (listed: boolean | null) =>
    listed === true ? colors.cyan : listed === false ? colors.caution : colors.textMuted
  const held = audit.data?.holdings.find((holding) => holding.mint === mint)?.balance ?? null
  const maxSell = maxAmount(held, tokenDecimals)
  const amount = typedAmount ?? (side === 'buy' ? other.presets[1] : wantsMax && maxSell !== null ? maxSell : '')
  // An alert's Exit, with the balance read and nothing to sell in this wallet.
  const nothingToSell = fromAlert && side === 'sell' && audit.data !== undefined && !(held !== null && held > 0)

  const debouncedAmount = useDebounced(amount, 350)
  const settled = immediateAmount === amount ? amount : debouncedAmount
  const liveBaseAmount = input.decimals !== null ? toBaseUnits(amount, input.decimals) : null
  const baseAmount = input.decimals !== null ? toBaseUnits(settled, input.decimals) : null
  const liveIntent: LiveSwapIntent = {
    mint,
    side,
    inputMint: input.mint,
    outputMint: output.mint,
    baseAmount: liveBaseAmount,
  }

  const quote = useQuery({
    // Once the wallet sent the swap, the receipt is all that is on screen: stop quoting.
    enabled: baseAmount !== null && mint.length > 0 && !sent,
    queryFn: ({ signal }) =>
      api.swapQuote({ inputMint: input.mint, outputMint: output.mint, amount: baseAmount as string }, signal),
    queryKey: ['swap-quote', input.mint, output.mint, baseAmount],
    refetchInterval: 20_000,
    retry: false,
    staleTime: 8_000,
  })

  const quoteHasError = quote.isError && baseAmount === liveBaseAmount
  const isNoRouteError = quoteHasError && isNoRouteQuoteError(quote.error)
  // Spinner runs strictly while debouncing or actively fetching — never when settled in an error state.
  const isQuoting = liveBaseAmount !== null && (baseAmount !== liveBaseAmount || quote.isFetching)
  // Immediately clear stale quotes on the exact render frame input, pair, or side changes, or if errored/expired.
  const resolved = resolveActiveQuote({
    quote: quote.data,
    intent: liveIntent,
    settledBaseAmount: baseAmount,
    isFetching: quote.isFetching,
    hasError: quoteHasError,
    now,
  })
  const data = resolved.active
  const staleReason = resolved.staleReason
  const guard = data?.guard
  const valuation = data?.valuation
  const exitQuote = data?.exitQuote ?? null
  const exitUnverified = Boolean(
    side === 'buy' && data && (guard?.exitUnverified || exitQuote?.status === 'unavailable'),
  )
  const lookalikeLeader = extra.data?.lookalikes.status === 'lookalikes' ? extra.data.lookalikes.leader : null
  // The CoinGecko fair-price check; reads as not available from an API older than the field.
  const premium = guard?.premiumVsCoinGeckoPct ?? null
  const onMainnet = cluster.id === 'solana:mainnet'
  const received = data && output.decimals !== null ? fromBaseUnits(data.outAmount, output.decimals) : null
  const minimum = data && output.decimals !== null ? fromBaseUnits(data.minOutAmount, output.decimals) : null
  const exitBack =
    exitQuote?.status === 'ok' && exitQuote.outAmount && input.decimals !== null
      ? fromBaseUnits(exitQuote.outAmount, input.decimals)
      : null
  const retryableBlock =
    side === 'buy' &&
    Boolean(
      guard?.blocked &&
      (guard.blockReason === 'extreme_impact' ||
        guard.blockReason === 'no_exit_route' ||
        guard.blockReason === 'extreme_roundtrip_loss'),
    )
  // "Passed" only for a LOW RISK verdict with no warnings and verified exit; anything else is caution or danger.
  const cautious = guard ? guard.verdict !== 'SAFE' || guard.warnings.length > 0 || exitUnverified : false
  const tone = !guard
    ? colors.textSecondary
    : guard.blocked || guard.verdict === 'DANGER'
      ? colors.danger
      : guard.requiresOverride || exitUnverified || cautious
        ? colors.caution
        : verdictColor(guard.verdict)
  // Permanently drop stored confirmation the instant any refresh, expiry, or risk change invalidates it,
  // so a subsequent refresh returning to prior output (e.g. 100 -> 97 -> 100) never auto-restores confirmation.
  const activeConfirmed = reconcileConfirmation(confirmed, liveIntent, data)
  if (confirmed !== null && activeConfirmed === null) {
    setConfirmed(null)
    setRevokedByRefresh(true)
  }
  const override = activeConfirmed !== null
  // Major for major (SOL, USDC, USDT): no rug check ran, so there is no score, pool share or depth to show.
  const majorPair = UNCHECKED_MINTS.has(input.mint) && UNCHECKED_MINTS.has(output.mint)
  const quoteKey = `${input.mint}>${output.mint}:${liveBaseAmount}`
  const fundsKey = (walletAddress: string | null) => ['swap-funds', `${walletAddress}:${quoteKey}`]
  const liveStateRef = useRef<{
    confirmed: ConfirmedSwapTerms | null
    intent: LiveSwapIntent
    quote: SwapQuoteResponse | null
    staleReason: ActiveQuoteResult['staleReason']
  }>({
    intent: liveIntent,
    confirmed: activeConfirmed,
    quote: data,
    staleReason,
  })
  useEffect(() => {
    liveStateRef.current = { intent: liveIntent, confirmed: activeConfirmed, quote: data, staleReason }
  })

  // What the wallet is missing for the swap on screen. Checked before showing "Review in wallet" so an empty
  // wallet, slow network, or amount switch never flashes an actionable swap button before balance is verified;
  // tapping Swap checks again right before signing.
  const fundsEnabled = onMainnet && session.address !== null && data !== null && !sent
  const funds = useQuery({
    enabled: fundsEnabled,
    queryFn: () =>
      data && session.address
        ? findSwapShortfall({ client, input, quote: data, walletAddress: session.address })
        : Promise.resolve(null),
    queryKey: fundsKey(session.address),
    retry: false,
    staleTime: 15_000,
  })
  const balanceStatus: BalanceCheckStatus = !fundsEnabled
    ? 'idle'
    : checkingFunds || funds.isPending || (funds.isFetching && funds.data === undefined && !funds.isError)
      ? 'checking'
      : balanceUnknown || funds.isError
        ? 'unknown'
        : typeof funds.data === 'string' && funds.data.length > 0
          ? 'shortfall'
          : 'sufficient'
  const shortfall = balanceStatus === 'shortfall' ? (funds.data ?? null) : null
  const balanceUnknownMessage =
    balanceStatus === 'unknown'
      ? 'Could not verify your mainnet balance right now (Solana RPC did not answer). Tap below to recheck — the quote and risk check above are live.'
      : null
  const needsOverride = Boolean(data && guard?.requiresOverride && !guard.blocked && !override)

  // A signature only means the wallet sent the swap: follow it until Solana confirms or rejects it.
  useEffect(() => {
    if (!sent) return
    const controller = new AbortController()
    void followSwap({ ...sent, signal: controller.signal })
      .catch((): SwapOutcome => ({ status: 'pending' }))
      .then((result) => {
        if (controller.signal.aborted) return
        if (result.status === 'confirmed') haptic.success()
        if (result.status === 'failed') haptic.error()
        setOutcome(result)
      })
    return () => controller.abort()
  }, [sent])

  useEffect(() => {
    const shown = Keyboard.addListener('keyboardDidShow', () => setKeyboardUp(true))
    const hidden = Keyboard.addListener('keyboardDidHide', () => setKeyboardUp(false))
    return () => {
      shown.remove()
      hidden.remove()
    }
  }, [])

  const cta = resolveSwapCta({
    balanceStatus,
    blocked: Boolean(guard?.blocked),
    isConnected: session.isConnected,
    isNoRoute: isNoRouteError,
    needsOverride,
    onMainnet,
    shortfall,
    side,
    staleReason,
  })

  /** Why the swap button is off (or what the recovery button does), in one line above it. */
  function blockedBecause(): {
    action?: { accessibilityLabel: string; kind: 'switch_mainnet' | 'refresh' | 'edit_amount'; label: string }
    /** The whole line is tappable: it scrolls to the row that turns the button on. */
    reveal?: boolean
    text: string
  } | null {
    if (busy || checkingFunds) return null
    if (guard?.blocked)
      return {
        text: retryableBlock
          ? 'Buy paused for this amount. Try a smaller amount above, or switch to Sell if you hold this token.'
          : 'The risk guard blocks this buy. Existing holders can still switch to Sell.',
      }
    if (!onMainnet)
      return {
        // The network is app-wide: say so before the tap, since stamps follow it (Settings switches back).
        action: {
          accessibilityLabel: 'Switch the whole app to Solana mainnet',
          kind: 'switch_mainnet',
          label: 'Switch app',
        },
        text: 'Swaps settle on mainnet; the app is on devnet. Switching moves stamps to mainnet too.',
      }
    if (!data && liveBaseAmount === null)
      return {
        text: tokenDecimals === null && side === 'sell' ? 'Loading token details…' : 'Enter an amount to get a quote.',
      }
    if (!data && staleReason === 'expired')
      return {
        action: {
          accessibilityLabel: 'Fetch a fresh swap quote',
          kind: 'refresh',
          label: 'Refresh',
        },
        text: 'This quote expired. Refresh to verify current route and risk.',
      }
    if (!data && staleReason === 'error')
      return {
        action: isNoRouteError
          ? {
              accessibilityLabel: 'Retry swap quote',
              kind: 'refresh',
              label: 'Retry',
            }
          : {
              accessibilityLabel: 'Focus amount field to edit amount',
              kind: 'edit_amount',
              label: 'Change amount',
            },
        text: isNoRouteError
          ? 'No swap route for this amount right now.'
          : 'Could not load a quote right now. Retry or change the amount.',
      }
    if (!data)
      return {
        text: `Updating quote for ${amount} ${input.symbol}…`,
      }
    if (needsOverride)
      return {
        reveal: true,
        text: exitUnverified
          ? 'Retry the exit check or turn on “I read the warnings” to continue.'
          : 'Turn on “I read the warnings” in the risk check to continue.',
      }
    return null
  }
  const hint = blockedBecause()

  function handleHintAction(kind: 'switch_mainnet' | 'refresh' | 'edit_amount') {
    if (kind === 'switch_mainnet') setCluster('solana:mainnet')
    else if (kind === 'refresh') void quote.refetch()
    else focusAmountInput()
  }

  function focusAmountInput() {
    haptic.tap()
    scroller.current?.scrollTo({ animated: true, y: 0 })
    amountInput.current?.focus()
  }

  async function recheckFunds() {
    if (!data || !session.address || checkingFunds) return
    haptic.tap()
    setCheckingFunds(true)
    setBalanceUnknown(false)
    setError(null)
    setBalanceNotice(null)
    try {
      const found = await findSwapShortfall({ client, input, quote: data, walletAddress: session.address })
      queryClient.setQueryData(fundsKey(session.address), found)
      if (!found) {
        haptic.success()
        setBalanceNotice('Mainnet balance verified — ready to review in wallet.')
      } else {
        haptic.warning()
      }
    } catch {
      setBalanceUnknown(true)
      setBalanceNotice('Could not reach Solana RPC to verify balance. Quote and risk check remain live.')
    } finally {
      setCheckingFunds(false)
    }
  }

  /** Scrolls the "I read the warnings" row to the middle of the window: it usually sits below the fold. */
  function revealOverride() {
    const { card, height, row } = overrideSpot.current
    const { content, view } = scrollBox.current
    if (view <= 0) return
    haptic.tap()
    const y = Math.min(Math.max(0, content - view), Math.max(0, card + row + height / 2 - view / 2))
    scroller.current?.scrollTo({ animated: true, y })
  }

  function updateAmount(next: string, immediate = false) {
    setTypedAmount(next)
    setImmediateAmount(immediate ? next : null)
    setConfirmed(null)
    setRevokedByRefresh(false)
    setBalanceUnknown(false)
    setBalanceNotice(null)
    setError(null)
    setRequoted(null)
    if (next.length > 0) setSwitchClearedNotice(false)
  }

  function changeSide(next: Side) {
    const nextAmount =
      next === 'buy' ? MAJORS[major].presets[1] : (floorDecimal(held !== null ? held / 2 : null, tokenDecimals) ?? '')
    setSide(next)
    setTypedAmount(nextAmount)
    setImmediateAmount(nextAmount)
    setConfirmed(null)
    setRevokedByRefresh(false)
    setBalanceUnknown(false)
    setBalanceNotice(null)
    setError(null)
    setRequoted(null)
    setSwitchClearedNotice(false)
  }

  function changeMajor(next: Major) {
    setChosenMajor(next)
    setConfirmed(null)
    setRevokedByRefresh(false)
    setBalanceUnknown(false)
    setBalanceNotice(null)
    setError(null)
    setRequoted(null)
    setSwitchClearedNotice(false)
    if (side === 'buy') {
      const nextAmount = MAJORS[next].presets[1]
      setTypedAmount(nextAmount)
      setImmediateAmount(nextAmount)
    }
  }

  function switchToListed(targetMint: string) {
    haptic.tap()
    const switched = planListedSwitch({
      currentSide: side,
      currentMajorMint: other.mint,
      currentAmount: amount,
      targetMint,
      fallbackMajorMint: WSOL_MINT,
    })
    setConfirmed(null)
    setRevokedByRefresh(false)
    setBalanceUnknown(false)
    setBalanceNotice(null)
    setError(null)
    setRequoted(null)
    setSwitchClearedNotice(switched.clearedBecauseIncompatible)
    router.replace({ pathname: '/swap', params: switched.params })
  }

  function trySmallerAmount() {
    haptic.tap()
    const parsed = Number(amount)
    if (Number.isFinite(parsed) && parsed > 0) {
      const halved = floorDecimal(parsed / 2, input.decimals ?? 6)
      if (halved) {
        updateAmount(halved, true)
        return
      }
    }
    updateAmount(other.presets[0], true)
  }

  async function swap() {
    const preCheck = validateSwapBeforeBuild({ quote: data, intent: liveIntent, confirmed: activeConfirmed })
    if (!preCheck.ok || !data) {
      haptic.warning()
      if (preCheck.ok === false && preCheck.reason === 'expired') {
        setRequoted(quoteKey)
        void quote.refetch()
      } else if (preCheck.ok === false) {
        if (preCheck.reason === 'override_required' || preCheck.reason === 'blocked') setConfirmed(null)
        setError({ title: 'Quote updated', message: preCheck.message, retryable: true })
      }
      return
    }
    const snapshotQuote = data
    const snapshotOverride = override
    setBusy(true)
    setError(null)
    setBalanceNotice(null)
    setRequoted(null)
    // Only a wallet that went quiet while holding the transaction can have sent it.
    let signing = false
    try {
      const walletAddress = session.address ?? (await session.connect()).address
      // An unfunded swap can only fail on the network after the user signed it, so check again right before signing.
      // What the tap finds replaces the background answer so the two never disagree.
      const balanceCheck = await findSwapShortfall({ client, input, quote: snapshotQuote, walletAddress }).then(
        (found) => {
          setBalanceUnknown(false)
          queryClient.setQueryData(fundsKey(walletAddress), found)
          return { ok: true as const, shortfall: found }
        },
        () => ({ ok: false as const, shortfall: null }),
      )
      if (!balanceCheck.ok) {
        haptic.warning()
        setBalanceUnknown(true)
        setBalanceNotice(
          'Could not verify your mainnet balance right now. Check RPC connectivity and tap Recheck balance.',
        )
        return
      }
      if (balanceCheck.shortfall) {
        haptic.warning()
        return
      }
      // Re-verify clicked snapshot AND any live quote/risk changes that arrived while waiting for the wallet.
      const finalCheck = validateSwapBeforeBuild({
        quote: snapshotQuote,
        latestQuote: liveStateRef.current.quote,
        latestStaleReason: liveStateRef.current.staleReason,
        intent: liveStateRef.current.intent,
        confirmed: liveStateRef.current.confirmed,
      })
      if (!finalCheck.ok) {
        haptic.warning()
        if (finalCheck.reason === 'override_required' || finalCheck.reason === 'blocked') {
          setConfirmed(null)
        }
        if (finalCheck.reason === 'expired') {
          setRequoted(quoteKey)
          void quote.refetch()
        } else {
          setError({ title: 'Quote updated', message: finalCheck.message, retryable: true })
        }
        return
      }
      const result = await executeSwap({
        client,
        expectedIntent: {
          inputMint: liveStateRef.current.intent.inputMint,
          outputMint: liveStateRef.current.intent.outputMint,
          inAmount: liveStateRef.current.intent.baseAmount as string,
        },
        getWallet: async () => {
          const wallet = await session.freshWallet()
          signing = true
          return wallet
        },
        override: snapshotOverride,
        quote: snapshotQuote,
        walletAddress,
      })
      setOutcome(null)
      setSent({ ...result, client })
    } catch (failure) {
      if (!signing && !session.isConnected && failure != null && $seekerConnectFailure.get() === failure) {
        router.push('/me')
        return
      }
      // A quote too old (or altered) is refused before the wallet sees anything. Not a failure: fetch a fresh one
      // and let the user look at it before tapping again.
      if (failure instanceof ApiError && (failure.code === 'quote_expired' || failure.code === 'quote_tampered')) {
        haptic.warning()
        setRequoted(quoteKey)
        void quote.refetch()
        return
      }
      // A cancel is checked first: backing out of the wallet picker also reads "session not established".
      const cancelled = isUserCancel(failure)
      if (!cancelled) haptic.error()
      const problem = describeError(failure)
      // The wallet may have sent the swap before the answer got lost: never invite a blind second try.
      setError(
        !cancelled && signing && (isWalletTimeout(failure) || isWalletSessionClosed(failure))
          ? {
              ...problem,
              message:
                'Your wallet did not answer in time. Check its activity list before you try again: the swap may already have gone through.',
            }
          : problem,
      )
    } finally {
      setBusy(false)
    }
  }

  return (
    <Screen glow={tone}>
      {session.address ? <SeekerGenesisProbe address={session.address} onHolder={setSgtHolder} /> : null}
      <ScreenHeader
        subtitle={`${shortAddress(mint, 6)} · Routed by Jupiter · signed in your wallet`}
        title={`Guarded swap · ${symbol}`}
      />
      <KeyboardAvoidingView behavior="padding" style={{ flex: 1 }}>
        <ScrollView
          // The bottom bar keeps the system navigation bar clear while it shows; the receipt has none.
          contentContainerStyle={[styles.content, { paddingBottom: sent ? insets.bottom + space.xxl : space.xl }]}
          keyboardShouldPersistTaps="handled"
          onContentSizeChange={(_, height) => {
            scrollBox.current.content = height
          }}
          onLayout={(event) => {
            scrollBox.current.view = event.nativeEvent.layout.height
          }}
          ref={scroller}
          showsVerticalScrollIndicator={false}
        >
          {sent ? (
            <SwapReceipt
              onDone={() => router.back()}
              onRetry={() => {
                setSent(null)
                setOutcome(null)
                void quote.refetch()
              }}
              outcome={outcome}
              signature={sent.signature}
            />
          ) : (
            <>
              <Card
                style={styles.identityCard}
                tone={
                  lookalikeLeader
                    ? colors.danger
                    : xray.data?.risk.verdict === 'DANGER'
                      ? colors.danger
                      : token?.verified === false
                        ? colors.caution
                        : undefined
                }
              >
                <View style={styles.inline}>
                  <TokenAvatar size={30} symbol={symbol} uri={token?.imageUrl ?? null} />
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <Txt numberOfLines={1} variant="smallStrong">
                      {symbol} · {shortAddress(mint, 6)}
                    </Txt>
                    <View style={styles.identityTags}>
                      {token ? (
                        <Tag
                          color={token.verified ? colors.cyan : colors.caution}
                          icon={token.verified ? 'ribbon' : 'alert-circle'}
                          label={token.verified ? 'CoinGecko listed' : 'Unlisted'}
                        />
                      ) : null}
                      {xray.data ? (
                        <VerdictBadge score={xray.data.risk.score} size="sm" verdict={xray.data.risk.verdict} />
                      ) : null}
                    </View>
                  </View>
                </View>
                {lookalikeLeader ? (
                  <View style={{ gap: 6 }}>
                    <Txt color={colors.danger} variant="caption">
                      Same ticker (${symbol}), different address: this mint is {shortAddress(mint, 4)} (unlisted), while
                      CoinGecko lists {shortAddress(lookalikeLeader.mint, 4)}.
                    </Txt>
                    <Button
                      full
                      icon="scan"
                      label={`Switch to listed $${lookalikeLeader.symbol} (${shortAddress(lookalikeLeader.mint, 4)})`}
                      onPress={() => switchToListed(lookalikeLeader.mint)}
                      size="sm"
                      variant="secondary"
                    />
                  </View>
                ) : null}
              </Card>
              {switchClearedNotice ? (
                <Notice
                  icon="information-circle"
                  message={`Switched to ${symbol} (${shortAddress(mint, 4)}). Previous amount could not carry over — enter an amount to continue.`}
                  tone={colors.info}
                />
              ) : null}
              {fromAlert ? (
                <Notice
                  icon="notifications"
                  message={
                    nothingToSell
                      ? `This wallet holds no ${symbol}, so there is nothing to exit. Connect the wallet that holds it.`
                      : !session.address
                        ? `From a Watchdog alert: connect your wallet to load your ${symbol} balance, then review the guarded sell.`
                        : `From a Watchdog alert: selling your whole ${symbol} balance for ${other.symbol}. Review the risk check, then approve in your wallet.`
                  }
                  tone={nothingToSell ? colors.caution : colors.info}
                />
              ) : null}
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
                    onChangeText={(value) => updateAmount(value.replace(',', '.').replace(/[^0-9.]/g, ''))}
                    placeholder="0"
                    placeholderTextColor={colors.textFaint}
                    ref={amountInput}
                    selectionColor={colors.mint}
                    style={styles.amount}
                    value={amount}
                  />
                  <Txt variant="h2">{input.symbol}</Txt>
                </View>
                <View style={styles.assetIdentityRow}>
                  <Txt color={colors.textMuted} variant="mono">
                    {inputIdentity.shortMint}
                  </Txt>
                  <Txt color={identityTone(inputIdentity.listed)} variant="caption">
                    · {inputIdentity.statusLabel}
                  </Txt>
                </View>
                {side === 'buy' ? (
                  <View style={styles.wrap}>
                    {other.presets.map((preset) => (
                      // The unit sits next to the amount above; without it, four presets fit one row at 360 dp.
                      <Chip
                        accessibilityLabel={`${preset} ${other.symbol}`}
                        key={preset}
                        label={preset}
                        onPress={() => updateAmount(preset, true)}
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
                        onPress={() => {
                          const next = floorDecimal(held * share, tokenDecimals)
                          if (next) updateAmount(next, true)
                        }}
                      />
                    ))}
                  </View>
                ) : null}
                <View style={styles.inline}>
                  <Txt variant="label">{side === 'buy' ? 'Pay with' : 'Receive'}</Txt>
                  {sgtDefault && chosenMajor === null ? (
                    <Txt numberOfLines={1} style={{ flex: 1, textAlign: 'right' }} variant="caption">
                      SKR by default for Seeker Genesis holders
                    </Txt>
                  ) : null}
                </View>
                <Segmented
                  onChange={changeMajor}
                  options={majorChoices.map((key) => ({
                    label: key.toUpperCase() === symbol.trim().toUpperCase() ? `${key} (listed)` : key,
                    value: key,
                  }))}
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
                    <View style={styles.assetIdentityInline}>
                      <Txt color={colors.textMuted} variant="mono">
                        {outputIdentity.shortMint}
                      </Txt>
                      <Txt color={identityTone(outputIdentity.listed)} numberOfLines={1} variant="caption">
                        · {outputIdentity.statusLabel}
                      </Txt>
                    </View>
                  </View>
                  {isQuoting ? <ActivityIndicator color={colors.mint} size="small" /> : null}
                </View>
                {data ? (
                  <View style={{ gap: 6 }}>
                    <View>
                      <Line
                        label="Minimum after slippage"
                        value={
                          minimum !== null
                            ? sameTickerPair
                              ? `${fmtAmount(minimum)} ${output.symbol} (${outputIdentity.shortMint})`
                              : `${fmtAmount(minimum)} ${output.symbol}`
                            : '—'
                        }
                      />
                      <Line
                        label={valuation?.source === 'coingecko' ? 'Pay ref (CoinGecko)' : 'Pay value (ref)'}
                        value={fmtUsd(valuation?.inUsd ?? data.inUsd)}
                      />
                      <Line
                        label={
                          valuation?.source === 'coingecko'
                            ? 'Received ref (CoinGecko)'
                            : valuation?.source === 'jupiter'
                              ? 'Received ref (Jupiter)'
                              : 'Received ref value'
                        }
                        tone={
                          valuation?.status === 'conflict'
                            ? colors.danger
                            : valuation?.status === 'unavailable'
                              ? colors.caution
                              : undefined
                        }
                        value={
                          valuation?.status === 'conflict'
                            ? 'Cannot value reliably'
                            : valuation?.status === 'unavailable'
                              ? 'Unavailable'
                              : fmtUsd(valuation?.refOutUsd ?? data.outUsd)
                        }
                      />
                      {side === 'buy' && exitQuote ? (
                        <Line
                          label="Immediate exit (this amount)"
                          tone={
                            exitQuote.status === 'no_route' ||
                            (exitQuote.roundTripLossPct !== null && exitQuote.roundTripLossPct >= 15)
                              ? colors.danger
                              : exitQuote.status === 'unavailable' ||
                                  (exitQuote.roundTripLossPct !== null && exitQuote.roundTripLossPct >= 5)
                                ? colors.caution
                                : colors.safe
                          }
                          value={
                            exitQuote.status === 'no_route'
                              ? 'No exit route'
                              : exitQuote.status === 'unavailable'
                                ? 'Unverified right now'
                                : [
                                    exitBack !== null ? `~${fmtAmount(exitBack)} ${input.symbol}` : null,
                                    exitQuote.outUsd !== null ? `(~${fmtUsd(exitQuote.outUsd)})` : null,
                                    exitQuote.roundTripLossPct !== null && exitQuote.roundTripLossPct > 0
                                      ? `−${exitQuote.roundTripLossPct}%`
                                      : null,
                                  ]
                                    .filter(Boolean)
                                    .join(' ') || 'Route found'
                          }
                        />
                      ) : null}
                      <Line label="Route" value={data.route.length > 0 ? data.route.join(' → ') : 'Jupiter'} />
                    </View>
                    {side === 'buy' && exitQuote ? (
                      <Txt variant="caption">
                        Immediate exit is a live point-in-time Jupiter estimate for this amount, not a guarantee of
                        future liquidity.
                      </Txt>
                    ) : null}
                    {valuation?.status === 'conflict' && valuation.note ? (
                      <Notice icon="warning" message={valuation.note} tone={colors.danger} />
                    ) : valuation?.status === 'unavailable' && valuation.note ? (
                      <Notice icon="information-circle" message={valuation.note} tone={colors.caution} />
                    ) : null}
                  </View>
                ) : staleReason === 'expired' ? (
                  <Notice
                    actionLabel="Refresh"
                    icon="time"
                    message="This quote expired. Fetch a fresh quote before reviewing or signing."
                    onAction={() => void quote.refetch()}
                    tone={colors.caution}
                  />
                ) : staleReason === 'error' ? (
                  <Notice
                    actionLabel="Retry"
                    icon="alert-circle"
                    message={describeError(quote.error).message}
                    onAction={() => void quote.refetch()}
                    tone={colors.caution}
                  />
                ) : liveBaseAmount === null ? (
                  <Txt variant="small">
                    {tokenDecimals === null && side === 'sell'
                      ? 'Loading token details…'
                      : 'Enter an amount to get a quote.'}
                  </Txt>
                ) : (
                  <Txt variant="small">
                    Updating quote for {amount} {input.symbol}…
                  </Txt>
                )}
              </Card>

              {guard ? (
                <View
                  onLayout={(event) => {
                    overrideSpot.current.card = event.nativeEvent.layout.y
                  }}
                >
                  <Card style={{ gap: space.md }} tone={tone}>
                    <View style={styles.inline}>
                      <Ionicons
                        color={tone}
                        name={
                          guard.blocked
                            ? 'hand-left'
                            : guard.requiresOverride || exitUnverified
                              ? 'warning'
                              : cautious
                                ? 'alert-circle'
                                : 'shield-checkmark'
                        }
                        size={22}
                      />
                      <Txt style={{ flex: 1 }} variant="h3">
                        {guard.blocked
                          ? side === 'buy'
                            ? 'Buy paused by risk guard'
                            : 'Swap blocked'
                          : exitUnverified && guard.verdict === 'SAFE'
                            ? 'Exit unverified — confirm or retry'
                            : guard.requiresOverride
                              ? 'Risk check: stop and read'
                              : cautious
                                ? 'Risk check: caution'
                                : 'Risk check passed'}
                      </Txt>
                      <VerdictBadge score={majorPair ? undefined : guard.score} size="sm" verdict={guard.verdict} />
                    </View>
                    <View>
                      <Line
                        label="Price impact"
                        tone={guard.priceImpactPct !== null && guard.priceImpactPct >= 3 ? colors.danger : undefined}
                        // From 3% on, the guard's warnings quote the impact to one decimal: the same number here.
                        value={
                          guard.priceImpactPct !== null && guard.priceImpactPct >= 3
                            ? `${Math.round(guard.priceImpactPct * 10) / 10}%`
                            : fmtShare(guard.priceImpactPct, 2)
                        }
                      />
                      {majorPair ? null : (
                        <Line
                          label="Fair price (CoinGecko)"
                          tone={
                            data?.valuation?.status === 'conflict'
                              ? colors.danger
                              : premium === null || premium < 2
                                ? undefined
                                : premium >= 5
                                  ? colors.danger
                                  : colors.caution
                          }
                          value={
                            data?.valuation?.status === 'conflict'
                              ? 'Conflicts with impact'
                              : fairPriceText(premium, side)
                          }
                        />
                      )}
                      {/* Only a measured share is shown: never a dash, and never for a major pair (nothing measured). */}
                      {!majorPair && guard.liquiditySharePct !== null ? (
                        <Line
                          label="Your trade vs pool liquidity"
                          tone={
                            guard.liquiditySharePct < 5
                              ? undefined
                              : guard.liquiditySharePct >= 100
                                ? colors.danger
                                : colors.caution
                          }
                          value={
                            guard.liquiditySharePct >= 100
                              ? 'more than the whole pool'
                              : guard.liquiditySharePct < 0.01
                                ? 'under 0.01%'
                                : fmtShare(guard.liquiditySharePct, 2)
                          }
                        />
                      ) : null}
                      <Line
                        label="Slippage tolerance"
                        value={
                          majorPair ? fmtBps(guard.slippageBps) : `${fmtBps(guard.slippageBps)} (set from pool depth)`
                        }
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
                    {exitUnverified && !guard.blocked ? (
                      <Button
                        icon="refresh"
                        label="Retry exit check"
                        loading={quote.isFetching}
                        onPress={() => {
                          haptic.tap()
                          setConfirmed(null)
                          void quote.refetch()
                        }}
                        size="sm"
                        variant="secondary"
                      />
                    ) : null}
                    {sameTickerPair ? (
                      <View style={styles.directionBox}>
                        <Txt color={colors.text} variant="smallStrong">
                          Same-ticker swap direction
                        </Txt>
                        <Txt color={colors.textSecondary} variant="caption">
                          Pay {amount || '—'} {inputIdentity.symbol} ({inputIdentity.shortMint} ·{' '}
                          {inputIdentity.statusLabel}) → Receive {received !== null ? fmtAmount(received) : '—'}{' '}
                          {outputIdentity.symbol} ({outputIdentity.shortMint} · {outputIdentity.statusLabel})
                        </Txt>
                      </View>
                    ) : null}
                    {revokedByRefresh && guard.requiresOverride && !guard.blocked && !override ? (
                      <Notice
                        icon="refresh"
                        message="Quote or risk terms changed on refresh. Review the updated details and confirm again."
                        tone={colors.caution}
                      />
                    ) : null}
                    {guard.requiresOverride && !guard.blocked ? (
                      // The whole row is one control: text, box and toggle. The toggle is drawn, not a native
                      // switch, so nothing inside the row can take the tap for itself or toggle twice.
                      <Pressable
                        accessibilityLabel="I read the warnings and want to swap anyway"
                        accessibilityRole="switch"
                        accessibilityState={{ checked: override }}
                        hitSlop={4}
                        onLayout={(event) => {
                          overrideSpot.current.row = event.nativeEvent.layout.y
                          overrideSpot.current.height = event.nativeEvent.layout.height
                        }}
                        onPress={() => {
                          if (!data) return
                          haptic.warning()
                          setRevokedByRefresh(false)
                          setConfirmed((current) =>
                            isConfirmationValid(current, liveIntent, data)
                              ? null
                              : createConfirmation(liveIntent, data),
                          )
                        }}
                        style={({ pressed }) => [
                          styles.override,
                          override && styles.overrideOn,
                          pressed && { opacity: 0.8 },
                        ]}
                      >
                        <Txt style={{ flex: 1 }} variant="smallStrong">
                          I read the warnings and want to swap anyway
                        </Txt>
                        <View style={[styles.toggleTrack, override && styles.toggleTrackOn]}>
                          <View style={[styles.toggleThumb, override && styles.toggleThumbOn]} />
                        </View>
                      </Pressable>
                    ) : null}
                    {guard.blocked && side === 'buy' ? (
                      <View style={styles.wrap}>
                        {retryableBlock ? (
                          <Button
                            icon="refresh"
                            label="Try smaller amount"
                            onPress={trySmallerAmount}
                            size="sm"
                            variant="secondary"
                          />
                        ) : null}
                        {held !== null && held > 0 ? (
                          <Button
                            icon="exit-outline"
                            label={`Sell ${symbol} instead`}
                            onPress={() => changeSide('sell')}
                            size="sm"
                            variant="secondary"
                          />
                        ) : null}
                      </View>
                    ) : null}
                    <Button
                      label="Open the full X-Ray"
                      onPress={() => router.push({ pathname: '/token/[mint]', params: { mint } })}
                      size="sm"
                      variant="ghost"
                    />
                  </Card>
                </View>
              ) : null}

              <Txt style={{ textAlign: 'center' }} variant="caption">
                MintLens takes no fee and never holds funds. Before signing, MintLens checks the wallet signer, target
                mints, input amount, slippage and allowed Solana programs.
              </Txt>
              <AttributionLine />
            </>
          )}
        </ScrollView>

        {sent ? null : (
          // Pinned under the scrolling content, so the button never starts off screen. What a tap answers, or why
          // the button is off, shows right above it, wherever the content is scrolled.
          <View style={[styles.footer, { paddingBottom: (keyboardUp ? 0 : insets.bottom) + space.md }]}>
            {requoted === quoteKey ? (
              <Notice
                icon="refresh"
                message="The quote was out of date, so MintLens fetched a fresh one. Check the numbers above and tap again."
                tone={colors.info}
              />
            ) : null}
            {error ? (
              <Notice
                actionLabel={error.batterySettings ? APP_SETTINGS_LABEL : undefined}
                icon="alert-circle"
                message={error.message}
                onAction={openAppSettings}
                tone={colors.danger}
              />
            ) : null}
            {balanceNotice ? (
              <Notice
                icon={balanceUnknown ? 'alert-circle' : 'checkmark-circle'}
                message={balanceNotice}
                tone={balanceUnknown ? colors.caution : colors.info}
              />
            ) : balanceUnknownMessage ? (
              <Notice icon="alert-circle" message={balanceUnknownMessage} tone={colors.caution} />
            ) : null}
            {shortfall ? <Notice icon="wallet-outline" message={shortfall} tone={colors.caution} /> : null}
            {sameTickerPair && data ? (
              <Txt color={colors.textSecondary} numberOfLines={2} style={{ textAlign: 'center' }} variant="caption">
                {inputIdentity.symbol} ({inputIdentity.shortMint} · {inputIdentity.shortStatus}) →{' '}
                {outputIdentity.symbol} ({outputIdentity.shortMint} · {outputIdentity.shortStatus})
              </Txt>
            ) : null}
            {hint ? (
              <Pressable
                // Only the reveal line is one control; otherwise its text and the Switch action are read apart.
                accessibilityRole={hint.reveal ? 'button' : undefined}
                accessible={Boolean(hint.reveal)}
                disabled={!hint.reveal}
                hitSlop={6}
                onPress={revealOverride}
                style={({ pressed }) => [styles.hint, pressed && { opacity: 0.7 }]}
              >
                <Txt
                  color={hint.reveal ? colors.text : undefined}
                  numberOfLines={3}
                  style={{ flexShrink: 1, textAlign: 'center' }}
                  variant="caption"
                >
                  {hint.text}
                </Txt>
                {hint.action ? (
                  <Pressable
                    accessibilityLabel={hint.action.accessibilityLabel}
                    accessibilityRole="button"
                    hitSlop={10}
                    onPress={() => handleHintAction(hint.action!.kind)}
                  >
                    <Txt color={colors.mint} variant="smallStrong">
                      {hint.action.label}
                    </Txt>
                  </Pressable>
                ) : null}
              </Pressable>
            ) : null}
            {/* A disabled button takes no taps: this wrapper does, and leads to the row that turns it on. Screen
                readers reach that through the line above, so the wrapper stays out of their way. */}
            <Pressable accessible={false} disabled={!hint?.reveal} onPress={revealOverride}>
              <Button
                disabled={cta.disabled}
                full
                icon={
                  cta.mode === 'blocked'
                    ? 'hand-left'
                    : cta.mode === 'edit_amount'
                      ? 'create-outline'
                      : cta.mode === 'checking_balance'
                        ? 'wallet-outline'
                        : cta.mode === 'retry_quote' || cta.mode === 'recheck_balance'
                          ? 'refresh'
                          : 'swap-horizontal'
                }
                label={cta.label}
                loading={
                  busy ||
                  checkingFunds ||
                  cta.mode === 'checking_balance' ||
                  (cta.mode === 'retry_quote' && quote.isFetching)
                }
                onPress={() => {
                  if (cta.mode === 'edit_amount') {
                    focusAmountInput()
                  } else if (cta.mode === 'retry_quote') {
                    haptic.tap()
                    void quote.refetch()
                  } else if (cta.mode === 'recheck_balance') {
                    void recheckFunds()
                  } else {
                    void swap()
                  }
                }}
                size="lg"
                variant={
                  cta.mode === 'swap'
                    ? guard?.requiresOverride
                      ? 'danger'
                      : 'primary'
                    : cta.mode === 'edit_amount' ||
                        cta.mode === 'retry_quote' ||
                        cta.mode === 'checking_balance' ||
                        cta.mode === 'recheck_balance'
                      ? 'secondary'
                      : guard?.requiresOverride
                        ? 'danger'
                        : 'primary'
                }
              />
            </Pressable>
          </View>
        )}
      </KeyboardAvoidingView>
    </Screen>
  )
}

const styles = StyleSheet.create({
  content: { paddingHorizontal: space.lg, paddingTop: space.xs, gap: space.lg },
  identityCard: { padding: space.md, gap: space.sm },
  identityTags: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 6, marginTop: 4 },
  inline: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  wrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  amountRow: { flexDirection: 'row', alignItems: 'center', gap: space.md },
  amount: { flex: 1, color: colors.text, fontFamily: font.bold, fontSize: 34, paddingVertical: 0 },
  assetIdentityRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: 6,
    marginTop: -4,
  },
  assetIdentityInline: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 6, marginTop: 2 },
  directionBox: {
    gap: 4,
    padding: 10,
    borderRadius: radius.sm,
    backgroundColor: colors.cardAlt,
    borderWidth: 1,
    borderColor: colors.borderStrong,
  },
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
    minHeight: 52,
    padding: 12,
    borderRadius: radius.md,
    backgroundColor: alpha(colors.danger, 0.08),
    borderWidth: 1,
    borderColor: alpha(colors.danger, 0.3),
  },
  overrideOn: { backgroundColor: alpha(colors.danger, 0.16), borderColor: alpha(colors.danger, 0.6) },
  toggleTrack: {
    width: 42,
    height: 24,
    borderRadius: 12,
    padding: 3,
    justifyContent: 'center',
    backgroundColor: colors.cardAlt,
    borderWidth: 1,
    borderColor: colors.borderStrong,
  },
  toggleTrackOn: { backgroundColor: alpha(colors.danger, 0.4), borderColor: alpha(colors.danger, 0.7) },
  toggleThumb: { width: 16, height: 16, borderRadius: 8, backgroundColor: colors.textMuted },
  toggleThumbOn: { alignSelf: 'flex-end', backgroundColor: colors.danger },
  receipt: { alignItems: 'center', gap: space.md, paddingVertical: space.xl },
  footer: {
    gap: space.sm,
    paddingHorizontal: space.lg,
    paddingTop: space.md,
    backgroundColor: colors.bgElevated,
    borderTopWidth: 1,
    borderTopColor: colors.border,
  },
  hint: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: space.md },
})
