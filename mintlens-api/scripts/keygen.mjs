// Generates a fresh Ed25519 keypair for the devnet fee relayer.
//
//   npm run keygen:relayer
//
// Prints the public address (fund it with devnet SOL: https://faucet.solana.com)
// and the secret in the format STAMP_RELAYER_SECRET_KEY expects. The secret is
// printed once and stored nowhere — put it in .dev.vars or `wrangler secret put`.
import { encodeBase58 } from '../src/solana.ts'

const pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])
const publicKey = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey))
const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey))
const seed = pkcs8.slice(pkcs8.length - 32)
const secret = new Uint8Array(64)
secret.set(seed, 0)
secret.set(publicKey, 32)

console.log(`Relayer address (fund on devnet): ${encodeBase58(publicKey)}`)
console.log(`STAMP_RELAYER_SECRET_KEY=${encodeBase58(secret)}`)
