import { Notice } from '@/components/ui'
import type { SourceState } from '@/lib/api/contract'
import { colors } from '@/lib/theme'

/** True when the API says a piece of data is missing, and why. A missing state (older API builds) is not a gap. */
export function isSourceGap(state: SourceState | undefined): state is Exclude<SourceState, 'ok'> {
  return state !== undefined && state !== 'ok'
}

/**
 * Data the API could not provide, told for what it is: never as a real empty list or a zero. Renders nothing for
 * `ok` or a missing state, so callers keep their own rendering there.
 */
export function SourceNotice({
  locked,
  none,
  state,
  what,
}: {
  /** Wording for `plan_restricted`, when the screen has its own. */
  locked?: string
  /** Wording for "CoinGecko has no such data" (`not_found`, `not_tracked`, `skipped`). */
  none: string
  state: SourceState | undefined
  /** The data, as the start of a sentence: "This wallet's trading record". */
  what: string
}) {
  if (!isSourceGap(state)) return null
  if (state === 'plan_restricted') {
    return (
      <Notice
        icon="lock-closed"
        message={locked ?? `${what}: available when the MintLens API runs on the CoinGecko Analyst plan.`}
        tone={colors.violet}
      />
    )
  }
  if (state === 'rate_limited' || state === 'unavailable') {
    return (
      <Notice
        icon="cloud-offline"
        message={`${what} did not load this time. Pull down to retry.`}
        tone={colors.caution}
      />
    )
  }
  return <Notice icon="information-circle-outline" message={none} tone={colors.textMuted} />
}
