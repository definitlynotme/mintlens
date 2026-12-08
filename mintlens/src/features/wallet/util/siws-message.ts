import type { AuthNonceResponse } from '@/lib/api/contract'

/**
 * Sign In With Solana message text (the same layout wallets produce natively).
 * Only used as a fallback for wallets that cannot handle a `sign_in_payload`.
 */
export function buildSiwsMessage(challenge: AuthNonceResponse, address: string): string {
  return [
    `${challenge.domain} wants you to sign in with your Solana account:`,
    address,
    '',
    challenge.statement,
    '',
    `URI: ${challenge.uri}`,
    'Version: 1',
    `Nonce: ${challenge.nonce}`,
    `Issued At: ${challenge.issuedAt}`,
    `Expiration Time: ${challenge.expirationTime}`,
  ].join('\n')
}
