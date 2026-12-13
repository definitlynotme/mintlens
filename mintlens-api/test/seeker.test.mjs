// Server-side Seeker identity: SGT ownership, .skr names, the Seeker tier, and the KV write budget.
// PDAs below were derived with @solana/kit's getProgramDerivedAddress and match findProgramAddress.
import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'
import { alertLimit } from '../src/alerts.ts'
import { createCtx, resetMemoForTests } from '../src/ctx.ts'
import { SGT_GROUP, decodeSgtMint, seekerAlertLimit, seekerIdentity, seekerProfile } from '../src/seeker.ts'
import { decodeBase58, encodeBase58, findProgramAddress, isOnEd25519Curve } from '../src/solana.ts'
import { getStore, memoryStoreWritesForTests } from '../src/store.ts'
import { SKR, b64, mockFetch, resetAll } from './helpers.mjs'

beforeEach(resetAll)

const TOKEN_2022 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'
const SKR_PARENT = 'F3A8kuikEiu6k2399oSJ1PWfcJYDHqpwoQ2e8psSDNuF'
/** A wallet whose PDAs are known from @solana/kit. */
const WALLET = 'D8ivhTxfD2hp4JEyCMtDMUN5NQCkao22NPKRYPSedZPU'
const MAIN_DOMAIN_OF_WALLET = '4fZxJLc5xQDpAUu11AhFkEvq3tTDLp2uk6qLBWkm55zZ'
const ALICE_NAME_ACCOUNT = '82VxVcUmTZJF7WdwfJtrGToaek6jiyD6jA4MP9JCTvTv'
const ALICE_REVERSE = '63wcVT1mN9rLM6PqSyzthUvZtc5XpShHp3msjGJdhNYn'
const SGT_MINT = 'Sgt1111111111111111111111111111111111111112'.replace(/1/g, 'A')
const OTHER_MINT = encodeBase58(new Uint8Array(32).fill(7))
const EMPTY_MINT = 'Empty111111111111111111111111111111111111112'.replace(/1/g, 'C')
const ENV = { COINGECKO_API_KEY: 'k', COINGECKO_API_TIER: 'demo', SESSION_SECRET: 'test-secret' }

const u16 = (n) => [n & 0xff, n >> 8]
const u32 = (n) => [n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, (n >>> 24) & 0xff]
const u64 = (n) => {
  const out = new Uint8Array(8)
  new DataView(out.buffer).setBigUint64(0, BigInt(n), true)
  return [...out]
}

/** A Token-2022 mint account with a MetadataPointer and a TokenGroupMember extension. */
function mintData({ group = SGT_GROUP, metadata = SGT_GROUP, member = 4242 } = {}) {
  const data = new Uint8Array(166)
  data[165] = 1 // account type: mint
  const pointer = [...u16(18), ...u16(64), ...new Uint8Array(32), ...decodeBase58(metadata)]
  const memberExt = [...u16(23), ...u16(72), ...new Uint8Array(32), ...decodeBase58(group), ...u64(member)]
  return new Uint8Array([...data, ...pointer, ...memberExt])
}

function mainDomainData(domain, tld = '.skr') {
  const enc = new TextEncoder()
  return new Uint8Array([109, 239, 227, 199, 98, 226, 66, 175, ...decodeBase58(ALICE_NAME_ACCOUNT), ...u32(tld.length), ...enc.encode(tld), ...u32(domain.length), ...enc.encode(domain)])
}

function nameRecord({ owner = WALLET, parent = SKR_PARENT, expiresAt = 0 } = {}) {
  const data = new Uint8Array(200)
  data.set(decodeBase58(parent), 8)
  data.set(decodeBase58(owner), 40)
  data.set(u64(expiresAt), 104)
  return data
}

function reverseRecord(label) {
  const data = new Uint8Array(200 + label.length + 4)
  data.set(new TextEncoder().encode(label), 200)
  return data
}

const account = (bytes, owner = TOKEN_2022) => ({ owner, data: [b64(bytes), 'base64'], lamports: 1, executable: false })

/** A mainnet RPC that knows one wallet: an SGT, a second Token-2022 mint, an empty account; SKR balance; and the name alice.skr. */
/** A Token-2022 token account as a 72-byte slice: mint, owner, amount (u64 LE). */
function tokenAccountSlice(mint, amount, size) {
  const data = new Uint8Array(size)
  data.set(decodeBase58(mint), 0)
  data.set(decodeBase58(WALLET), 32)
  new DataView(data.buffer).setBigUint64(64, BigInt(amount), true)
  return data
}

function chain({ tokenSize = 72, sgt = true, primary = true, owned = true, scanBlocked = false, skr = 0, failSgt = false, failSkr = false, nameOwner = WALLET, expiresAt = 0, extraNames = 0, spamNfts = 0 } = {}) {
  return mockFetch({
    rpc: {
      getTokenAccountsByOwner: ([owner, filter]) => {
        if (filter.mint === SKR) {
          if (failSkr) return { error: 'Node is unavailable' }
          return { value: skr > 0 && owner === WALLET ? [{ account: { data: { parsed: { info: { mint: SKR, tokenAmount: { uiAmount: skr } } } } } }] : [] }
        }
        if (failSgt) return { error: 'Node is unavailable' }
        if (owner !== WALLET) return { value: [] }
        const row = (mint, amount) => ({ pubkey: `${mint.slice(0, 40)}ta`, account: { data: [b64(tokenAccountSlice(mint, amount, tokenSize)), 'base64'] } })
        const spam = Array.from({ length: spamNfts }, (_, i) => row(encodeBase58(new Uint8Array(32).fill(0).map((_, j) => (j < 4 ? (i >> (8 * j)) & 0xff : 9))), 1))
        return { value: [...spam, ...(sgt ? [row(SGT_MINT, 1)] : []), row(OTHER_MINT, 1), row(encodeBase58(new Uint8Array(32).fill(8)), 5), row(EMPTY_MINT, 0)] }
      },
      getMultipleAccounts: ([addresses]) => ({
        value: addresses.map((address) => {
          if (address === SGT_MINT) return account(mintData())
          if (address === OTHER_MINT) return account(mintData({ group: SKR }))
          if (address === ALICE_REVERSE) return account(reverseRecord('alice'), 'ALTNSZ46uaAUU7XUV6awvdorLGqAsPwa9shm7h4uP2FK')
          return null
        }),
      }),
      getAccountInfo: ([address]) => {
        if (address === MAIN_DOMAIN_OF_WALLET && primary) return { value: account(mainDomainData('alice'), 'TLDHkysf5pCnKsVA4gXpNvmy7psXLPEu4LAdDJthT9S') }
        if (address === ALICE_NAME_ACCOUNT) return { value: account(nameRecord({ owner: nameOwner, expiresAt }), 'ALTNSZ46uaAUU7XUV6awvdorLGqAsPwa9shm7h4uP2FK') }
        return { value: null }
      },
      getProgramAccounts: ([, config]) => {
        if (scanBlocked) return { error: 'Method getProgramAccounts is not available' }
        const ownerFilter = config.filters.find((f) => f.memcmp.offset === 40)
        if (!owned || ownerFilter.memcmp.bytes !== WALLET) return []
        const row = (pubkey) => ({ pubkey, account: { data: [b64(new Uint8Array(u64(0))), 'base64'] } })
        return [row(ALICE_NAME_ACCOUNT), ...Array.from({ length: extraNames }, (_, i) => row(`Name${String(i).padStart(4, '0')}`.padEnd(44, 'x')))]
      },
    },
  })
}

const rpcCalls = (fetchFn) => fetchFn.calls.filter((c) => c.rpcMethod).length

// ── Pieces ───────────────────────────────────────────────────────────────────

test('PDAs match @solana/kit, bumps below 255 included', async () => {
  assert.deepEqual(await findProgramAddress(['main_domain', decodeBase58(WALLET)], 'TLDHkysf5pCnKsVA4gXpNvmy7psXLPEu4LAdDJthT9S'), { address: MAIN_DOMAIN_OF_WALLET, bump: 255 })
  assert.deepEqual(await findProgramAddress(['main_domain', decodeBase58(SKR)], 'TLDHkysf5pCnKsVA4gXpNvmy7psXLPEu4LAdDJthT9S'), { address: 'FbENkcbWFuKQYMwY1rzwfrJChiwfNFMFqppAk3m1BcfS', bump: 254 })
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`ALT Name Service${ALICE_NAME_ACCOUNT}`)))
  assert.deepEqual(await findProgramAddress([hash, decodeBase58('4RKP4BEMu5sXBfXSH7xN2owtQrnAJvhhwtBBmj9JEYkA'), new Uint8Array(32)], 'ALTNSZ46uaAUU7XUV6awvdorLGqAsPwa9shm7h4uP2FK'), { address: ALICE_REVERSE, bump: 253 })
  // Wallet keys are curve points; a PDA is not.
  assert.equal(isOnEd25519Curve(decodeBase58(WALLET)), true)
  assert.equal(isOnEd25519Curve(decodeBase58(MAIN_DOMAIN_OF_WALLET)), false)
})

test('an SGT is a Token-2022 mint whose group member and metadata pointer both name the SGT group', () => {
  assert.deepEqual(decodeSgtMint(mintData({ member: 77 })), { memberNumber: 77 })
  assert.equal(decodeSgtMint(mintData({ group: SKR })), null)
  assert.equal(decodeSgtMint(mintData({ metadata: SKR })), null)
  const notMint = mintData()
  notMint[165] = 2
  assert.equal(decodeSgtMint(notMint), null)
  assert.equal(decodeSgtMint(new Uint8Array(82)), null)
})

// ── Profile ──────────────────────────────────────────────────────────────────

test('profile: SGT mint, primary .skr name, Seeker tier', async () => {
  const fetchFn = chain()
  const profile = await seekerProfile(createCtx(ENV, fetchFn), WALLET)
  assert.deepEqual(profile.sgt, [{ mint: SGT_MINT, memberNumber: 4242 }])
  assert.deepEqual(profile.sgtMints, [SGT_MINT])
  assert.equal(profile.sgtSource, 'chain')
  assert.deepEqual(profile.skrName, { name: 'alice.skr', primary: true, others: 0 })
  assert.equal(profile.skrNameLookup, 'full')
  assert.equal(profile.tier.level, 'seeker')
  assert.equal(profile.tier.alertLimit, 25)
  assert.equal(profile.cached, false)
  // The empty token account's mint was never fetched.
  const multi = fetchFn.calls.find((c) => c.rpcMethod === 'getMultipleAccounts' && c.rpcParams[0].includes(SGT_MINT))
  assert.deepEqual(multi.rpcParams[0], [SGT_MINT, OTHER_MINT])
  // The primary name was enough: no program scan.
  assert.ok(!fetchFn.calls.some((c) => c.rpcMethod === 'getProgramAccounts'))
})

test('profile: an RPC that ignores dataSlice still yields the same SGT', async () => {
  const profile = await seekerProfile(createCtx(ENV, chain({ tokenSize: 165 })), WALLET)
  assert.deepEqual(profile.sgt, [{ mint: SGT_MINT, memberNumber: 4242 }])
})

test('profile: no primary name falls back to the names the wallet holds', async () => {
  const profile = await seekerProfile(createCtx(ENV, chain({ primary: false, sgt: false, skr: 150 })), WALLET)
  assert.deepEqual(profile.skrName, { name: 'alice.skr', primary: false, others: 0 })
  assert.equal(profile.skrNameLookup, 'full')
  assert.deepEqual(profile.sgt, [])
  assert.equal(profile.tier.level, 'skr')
  assert.equal(profile.skrBalance, 150)
})

test('profile: a blocked program scan leaves the primary name only, and says so', async () => {
  const profile = await seekerProfile(createCtx(ENV, chain({ primary: false, scanBlocked: true })), WALLET)
  assert.equal(profile.skrName, null)
  assert.equal(profile.skrNameLookup, 'primary-only')
  assert.equal(profile.tier.level, 'seeker')
})

test('profile: a primary name that moved to someone else or expired is not shown', async () => {
  const moved = await seekerProfile(createCtx(ENV, chain({ owned: false, nameOwner: SKR })), WALLET)
  assert.equal(moved.skrName, null)
  resetAll()
  const expired = await seekerProfile(createCtx(ENV, chain({ owned: false, expiresAt: 1_000 })), WALLET)
  assert.equal(expired.skrName, null)
})

test('profile: nothing held means the free tier; an unreadable SGT read is null, not "no SGT"', async () => {
  const stranger = 'GT22s89nU4iWFkNXj1Bw6uYhJJWDRPpShHt4Bk8f99Te'
  const none = await seekerProfile(createCtx(ENV, chain()), stranger)
  assert.deepEqual(none.sgt, [])
  assert.equal(none.skrName, null)
  assert.equal(none.tier.level, 'free')
  resetAll()
  const down = await seekerProfile(createCtx(ENV, chain({ failSgt: true })), WALLET)
  assert.equal(down.sgt, null)
  assert.equal(down.tier.level, 'free')
})

test('profile: a bad address is a 400', async () => {
  await assert.rejects(seekerProfile(createCtx(ENV, chain()), 'not-a-wallet'), (error) => error.status === 400 && error.code === 'bad_wallet')
})

// ── Caching and the KV write budget ─────────────────────────────────────────

test('cache: a holder is stored once for 24 h after a sign-in, then served without chain reads', async () => {
  const fetchFn = chain()
  await seekerIdentity(createCtx(ENV, fetchFn), WALLET, { refresh: true })
  assert.equal(memoryStoreWritesForTests(), 1)
  resetMemoForTests() // the isolate forgets; storage remembers
  const before = rpcCalls(fetchFn)
  const { identity, cached } = await seekerIdentity(createCtx(ENV, fetchFn), WALLET)
  assert.equal(cached, true)
  assert.deepEqual(identity.sgt, [{ mint: SGT_MINT, memberNumber: 4242 }])
  assert.equal(rpcCalls(fetchFn), before, 'no RPC for a stored identity')
  assert.equal(memoryStoreWritesForTests(), 1)
})

test('cache: looking up wallets that hold nothing writes nothing', async () => {
  const fetchFn = chain()
  for (const wallet of ['GT22s89nU4iWFkNXj1Bw6uYhJJWDRPpShHt4Bk8f99Te', SKR, '4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T']) {
    await seekerProfile(createCtx(ENV, fetchFn), wallet)
  }
  assert.equal(memoryStoreWritesForTests(), 0)
  // The isolate still remembers them: asking again costs no chain read for the identity.
  const before = fetchFn.calls.filter((c) => c.rpcMethod === 'getTokenAccountsByOwner' && c.rpcParams[1].programId).length
  await seekerIdentity(createCtx(ENV, fetchFn), SKR)
  assert.equal(fetchFn.calls.filter((c) => c.rpcMethod === 'getTokenAccountsByOwner' && c.rpcParams[1].programId).length, before)
})

test('cache: a partial answer is neither stored nor remembered', async () => {
  const fetchFn = chain({ failSgt: true })
  await seekerIdentity(createCtx(ENV, fetchFn), WALLET)
  await seekerIdentity(createCtx(ENV, fetchFn), WALLET)
  assert.equal(memoryStoreWritesForTests(), 0)
  assert.equal(fetchFn.calls.filter((c) => c.rpcMethod === 'getTokenAccountsByOwner' && c.rpcParams[1].programId).length, 4, 'asked again (each read tries both mainnet nodes)')
})

test('refresh skips the caches (after a sign-in)', async () => {
  const fetchFn = chain()
  await seekerIdentity(createCtx(ENV, fetchFn), WALLET)
  const before = rpcCalls(fetchFn)
  const { cached } = await seekerIdentity(createCtx(ENV, fetchFn), WALLET, { refresh: true })
  assert.equal(cached, false)
  assert.ok(rpcCalls(fetchFn) > before)
})

// ── Entitlement ──────────────────────────────────────────────────────────────

test('watchdog limit: an SGT holder without SKR gets the Seeker tier', async () => {
  assert.equal(await alertLimit(createCtx(ENV, chain({ skr: 0 })), WALLET), 25)
})

test('watchdog limit: 100 SKR is enough without an SGT, and skips the SGT read', async () => {
  const fetchFn = chain({ sgt: false, skr: 100 })
  assert.equal(await seekerAlertLimit(createCtx(ENV, fetchFn), WALLET), 25)
  assert.ok(!fetchFn.calls.some((c) => c.rpcMethod === 'getTokenAccountsByOwner' && c.rpcParams[1].programId))
})

test('watchdog limit: neither means 5; nothing readable is a 503, never a silent downgrade', async () => {
  assert.equal(await seekerAlertLimit(createCtx(ENV, chain({ sgt: false, skr: 99 })), WALLET), 5)
  resetAll()
  await assert.rejects(seekerAlertLimit(createCtx(ENV, chain({ sgt: false, failSkr: true, failSgt: true })), WALLET), (error) => error.status === 503)
  resetAll()
  // An unreadable SKR balance with a readable SGT is still enough to grant the tier.
  assert.equal(await seekerAlertLimit(createCtx(ENV, chain({ failSkr: true })), WALLET), 25)
})

test('SGT_TEST_WALLETS stands in for an SGT in development, is labelled, and is never stored', async () => {
  const stranger = '4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T'
  const env = { ...ENV, SGT_TEST_WALLETS: ` ${stranger} , junk` }
  const profile = await seekerProfile(createCtx(env, chain()), stranger)
  assert.equal(profile.sgtSource, 'test-allowlist')
  assert.equal(profile.tier.level, 'seeker')
  assert.match(profile.tier.reason, /development/)
  assert.equal(memoryStoreWritesForTests(), 0)
  assert.equal(await seekerAlertLimit(createCtx(env, chain()), stranger), 25)
})

// ── Review fixes: KV writes only after sign-in, stale records, name-scan CPU, Token-2022 paging ──

test('KV: public lookups of a holder never write, however often they are repeated', async () => {
  const fetchFn = chain()
  for (let i = 0; i < 5; i++) {
    resetMemoForTests()
    await seekerProfile(createCtx(ENV, fetchFn), WALLET)
  }
  assert.equal(memoryStoreWritesForTests(), 0)
})

test('KV: a sign-in refresh with nothing changed skips the write', async () => {
  const fetchFn = chain()
  await seekerIdentity(createCtx(ENV, fetchFn), WALLET, { refresh: true })
  await seekerIdentity(createCtx(ENV, fetchFn), WALLET, { refresh: true })
  await seekerIdentity(createCtx(ENV, fetchFn), WALLET, { refresh: true })
  assert.equal(memoryStoreWritesForTests(), 1)
})

test('KV: a refresh overwrites a moved name and removes a record whose SGT and name are gone', async () => {
  await seekerIdentity(createCtx(ENV, chain()), WALLET, { refresh: true })
  assert.equal(memoryStoreWritesForTests(), 1)
  // The primary name moved away; the SGT is still there: overwritten.
  await seekerIdentity(createCtx(ENV, chain({ primary: false, owned: false })), WALLET, { refresh: true })
  assert.equal(memoryStoreWritesForTests(), 2)
  resetMemoForTests()
  let { identity } = await seekerIdentity(createCtx(ENV, chain({ failSgt: true })), WALLET)
  assert.equal(identity.skrName, null)
  assert.deepEqual(identity.sgt, [{ mint: SGT_MINT, memberNumber: 4242 }])
  // A partial read changes nothing.
  await seekerIdentity(createCtx(ENV, chain({ failSgt: true, primary: false, owned: false })), WALLET, { refresh: true })
  assert.equal(memoryStoreWritesForTests(), 2)
  // SGT and name gone: removed, so a stale positive cannot survive.
  await seekerIdentity(createCtx(ENV, chain({ sgt: false, primary: false, owned: false })), WALLET, { refresh: true })
  assert.equal(memoryStoreWritesForTests(), 3)
  resetMemoForTests()
  ;({ identity } = await seekerIdentity(createCtx(ENV, chain({ sgt: false, primary: false, owned: false })), WALLET))
  assert.deepEqual(identity.sgt, [])
})

test('names: a wallet holding many names gets at most 5 reverse lookups and the full count', async () => {
  const fetchFn = chain({ primary: false, extraNames: 40 })
  const profile = await seekerProfile(createCtx(ENV, fetchFn), WALLET)
  assert.deepEqual(profile.skrName, { name: 'alice.skr', primary: false, others: 40 })
  const reverse = fetchFn.calls.filter((c) => c.rpcMethod === 'getMultipleAccounts' && !c.rpcParams[0].includes(SGT_MINT))
  assert.equal(reverse.length, 1)
  assert.equal(reverse[0].rpcParams[0].length, 5)
})

// ── Second review: refused name scans, raw token slices, too many candidates, memo after sign-in ──

const storedIdentity = async () => JSON.parse(await getStore(ENV).get(`seeker:v1:${WALLET}`))

test('KV: a refused owned-name scan never deletes and never flips writes (DG-1)', async () => {
  // A held (non-primary) name: a refused scan leaves it unknown, not gone.
  await seekerIdentity(createCtx(ENV, chain({ primary: false })), WALLET, { refresh: true })
  assert.equal(memoryStoreWritesForTests(), 1)
  // Scans refused and allowed in turn, many sign-ins: nothing changes, nothing is written.
  for (let i = 0; i < 8; i++) {
    await seekerIdentity(createCtx(ENV, chain(i % 2 ? { primary: false } : { primary: false, scanBlocked: true })), WALLET, { refresh: true })
  }
  assert.equal(memoryStoreWritesForTests(), 1)
  // With the scan refused and the SGT gone, the stored name stays and only the SGT changes.
  await seekerIdentity(createCtx(ENV, chain({ sgt: false, primary: false, scanBlocked: true })), WALLET, { refresh: true })
  assert.equal(memoryStoreWritesForTests(), 2)
  const recent = (await seekerIdentity(createCtx(ENV, chain()), WALLET)).identity
  assert.equal(recent.skrName?.name, 'alice.skr')
  assert.deepEqual(recent.sgt, [])
  const stored = await storedIdentity()
  assert.deepEqual(stored.sgt, [])
  assert.deepEqual(stored.skrName, { name: 'alice.skr', primary: false, others: 0 })
  assert.equal(stored.skrNameLookup, 'full')
})

test('KV: a refused owned-name scan drops a stored PRIMARY name, which it just read as absent (S6-2)', async () => {
  await seekerIdentity(createCtx(ENV, chain()), WALLET, { refresh: true })
  assert.equal((await storedIdentity()).skrName.primary, true)
  await seekerIdentity(createCtx(ENV, chain({ primary: false, scanBlocked: true })), WALLET, { refresh: true })
  const stored = await storedIdentity()
  assert.deepEqual(stored.sgt, [{ mint: SGT_MINT, memberNumber: 4242 }])
  assert.equal(stored.skrName, null)
  assert.equal(stored.skrNameLookup, 'primary-only')
  resetAll()
  // A record that held only that primary name is removed.
  await seekerIdentity(createCtx(ENV, chain({ sgt: false })), WALLET, { refresh: true })
  assert.equal(memoryStoreWritesForTests(), 1)
  await seekerIdentity(createCtx(ENV, chain({ sgt: false, primary: false, scanBlocked: true })), WALLET, { refresh: true })
  assert.equal(await getStore(ENV).get(`seeker:v1:${WALLET}`), null)
})

test('memo: a public lookup the isolate remembers needs no KV read (S6-5)', async () => {
  const kv = new Map()
  let reads = 0
  const env = {
    ...ENV,
    ALERTS_KV: {
      get: async (key) => (reads++, kv.get(key) ?? null),
      put: async (key, value) => void kv.set(key, value),
      delete: async (key) => void kv.delete(key),
    },
  }
  const fetchFn = chain()
  await seekerIdentity(createCtx(env, fetchFn), WALLET, { refresh: true })
  assert.ok(kv.has(`seeker:v1:${WALLET}`))
  const before = { reads, rpc: rpcCalls(fetchFn) }
  const { identity, cached } = await seekerIdentity(createCtx(env, fetchFn), WALLET)
  assert.equal(cached, true)
  assert.deepEqual(identity.sgt, [{ mint: SGT_MINT, memberNumber: 4242 }])
  assert.equal(reads, before.reads)
  assert.equal(rpcCalls(fetchFn), before.rpc)
})

test('memo: recheck a former holder after another isolate deletes the positive record', async () => {
  await seekerIdentity(createCtx(ENV, chain()), WALLET, { refresh: true })
  await getStore(ENV).delete('seeker:v1:' + WALLET)
  const now = Date.now
  const later = now() + 11 * 60_000
  Date.now = () => later
  try {
    const { identity, cached } = await seekerIdentity(createCtx(ENV, chain({ sgt: false, primary: false, owned: false })), WALLET)
    assert.equal(cached, false)
    assert.deepEqual(identity.sgt, [])
    assert.equal(identity.skrName, null)
  } finally {
    Date.now = now
  }
})

test('memo: a refused scan on sign-in keeps a 6 h full answer that still holds (S6-5)', async () => {
  await seekerIdentity(createCtx(ENV, chain({ primary: false })), WALLET, { refresh: true })
  await seekerIdentity(createCtx(ENV, chain({ primary: false, scanBlocked: true })), WALLET, { refresh: true })
  const kept = (await seekerIdentity(createCtx(ENV, chain()), WALLET)).identity
  assert.equal(kept.skrNameLookup, 'full')
  assert.deepEqual(kept.skrName, { name: 'alice.skr', primary: false, others: 0 })
  resetAll()
  // A remembered primary name the refused scan found absent is not kept.
  await seekerIdentity(createCtx(ENV, chain()), WALLET, { refresh: true })
  await seekerIdentity(createCtx(ENV, chain({ primary: false, scanBlocked: true })), WALLET, { refresh: true })
  const replaced = (await seekerIdentity(createCtx(ENV, chain()), WALLET)).identity
  assert.equal(replaced.skrName, null)
  assert.equal(replaced.skrNameLookup, 'primary-only')
})

test('KV: with nothing stored, a refused owned-name scan writes nothing', async () => {
  await seekerIdentity(createCtx(ENV, chain({ primary: false, scanBlocked: true })), WALLET, { refresh: true })
  assert.equal(memoryStoreWritesForTests(), 0)
})

test('SGT: token accounts are read as 72-byte raw slices; only single-token accounts are candidates (DG-2)', async () => {
  const fetchFn = chain()
  await seekerProfile(createCtx(ENV, fetchFn), WALLET)
  const read = fetchFn.calls.find((c) => c.rpcMethod === 'getTokenAccountsByOwner' && c.rpcParams[1].programId)
  assert.deepEqual(read.rpcParams[2], { encoding: 'base64', dataSlice: { offset: 0, length: 72 }, commitment: 'confirmed' })
  const multi = fetchFn.calls.find((c) => c.rpcMethod === 'getMultipleAccounts' && c.rpcParams[0].includes(SGT_MINT))
  assert.deepEqual(multi.rpcParams[0], [SGT_MINT, OTHER_MINT])
})

test('SGT: more candidates than can be checked and no SGT among them is unknown, not "no SGT" (DG-3)', async () => {
  const many = await seekerIdentity(createCtx(ENV, chain({ sgt: false, spamNfts: 300 })), WALLET, { refresh: true })
  assert.equal(many.identity.sgt, null)
  assert.equal(memoryStoreWritesForTests(), 0)
  resetAll()
  // Exactly at the limit, every candidate was checked: a definite answer.
  const atLimit = await seekerIdentity(createCtx(ENV, chain({ sgt: false, spamNfts: 299 })), WALLET)
  assert.deepEqual(atLimit.identity.sgt, [])
  resetAll()
  // An SGT among those checked is still found.
  const found = await seekerIdentity(createCtx(ENV, chain({ spamNfts: 250 })), WALLET)
  assert.deepEqual(found.identity.sgt, [{ mint: SGT_MINT, memberNumber: 4242 }])
})

test('watchdog limit: a wallet too big to finish the SGT check gets the base limit, not a 503 forever', async () => {
  assert.equal(await seekerAlertLimit(createCtx(ENV, chain({ sgt: false, spamNfts: 300, skr: 99 })), WALLET), 5)
  resetAll()
  assert.equal(await seekerAlertLimit(createCtx(ENV, chain({ sgt: false, spamNfts: 300, skr: 100 })), WALLET), 25)
  resetAll()
  // The SKR balance unreadable as well: that is an outage, still a 503.
  await assert.rejects(
    seekerAlertLimit(createCtx(ENV, chain({ sgt: false, spamNfts: 300, failSkr: true })), WALLET),
    (error) => error.status === 503,
  )
  resetAll()
  const profile = await seekerProfile(createCtx(ENV, chain({ sgt: false, spamNfts: 300, skr: 0 })), WALLET)
  assert.equal(profile.sgt, null)
  assert.equal(profile.tier.level, 'free')
  assert.equal(profile.tier.alertLimit, 5)
  assert.match(profile.tier.reason, /too many tokens/)
  assert.equal(memoryStoreWritesForTests(), 0)
})

test('memo: after a sign-in refresh the next public lookup needs no chain read (DG-6)', async () => {
  const fetchFn = chain({ sgt: false, primary: false, owned: false })
  await seekerIdentity(createCtx(ENV, fetchFn), WALLET, { refresh: true })
  const before = rpcCalls(fetchFn)
  const { cached } = await seekerIdentity(createCtx(ENV, fetchFn), WALLET)
  assert.equal(cached, true)
  assert.equal(rpcCalls(fetchFn), before)
})
