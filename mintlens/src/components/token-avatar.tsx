import { Image } from 'expo-image'
import { LinearGradient } from 'expo-linear-gradient'
import { useState } from 'react'
import { Text, View } from 'react-native'

import { colors, font } from '@/lib/theme'

const FALLBACK_PAIRS: readonly (readonly [string, string])[] = [
  ['#3DF5B6', '#2BD9F5'],
  ['#9A7BFF', '#2BD9F5'],
  ['#FFC043', '#FF7A59'],
  ['#6FA8FF', '#9A7BFF'],
  ['#FF5470', '#9A7BFF'],
]

function pairFor(seed: string): readonly [string, string] {
  let hash = 0
  for (let i = 0; i < seed.length; i++) hash = (hash * 31 + seed.charCodeAt(i)) >>> 0
  return FALLBACK_PAIRS[hash % FALLBACK_PAIRS.length]
}

type LoadState = { uri: string; status: 'loaded' | 'failed' }

/**
 * Token logo from CoinGecko over a deterministic monogram.
 *
 * Most long-tail tokens have no logo, a dead IPFS link, or a gateway that takes
 * ten seconds to answer. The monogram is always there first, so a row never shows
 * an empty circle; the logo replaces it only once it has actually loaded.
 */
export function TokenAvatar({
  size = 40,
  symbol,
  uri,
}: {
  size?: number
  symbol: string
  uri: string | null | undefined
}) {
  const [load, setLoad] = useState<LoadState | null>(null)
  const source = uri || null
  const status = source && load?.uri === source ? load.status : 'pending'
  const monogram =
    (symbol || '?')
      .replace(/[^A-Za-z0-9]/g, '')
      .slice(0, 2)
      .toUpperCase() || '?'

  return (
    <View
      style={{ width: size, height: size, borderRadius: size / 2, overflow: 'hidden', backgroundColor: colors.cardAlt }}
    >
      {status !== 'loaded' ? (
        <LinearGradient
          colors={pairFor(symbol || '?')}
          end={{ x: 1, y: 1 }}
          start={{ x: 0, y: 0 }}
          style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}
        >
          <Text
            allowFontScaling={false}
            style={{ color: '#04101A', fontFamily: font.bold, fontSize: Math.round(size * 0.36) }}
          >
            {monogram}
          </Text>
        </LinearGradient>
      ) : null}
      {source && status !== 'failed' ? (
        <Image
          cachePolicy="memory-disk"
          contentFit="cover"
          onError={() => setLoad({ uri: source, status: 'failed' })}
          onLoad={() => setLoad({ uri: source, status: 'loaded' })}
          recyclingKey={source}
          source={{ uri: source }}
          style={{ position: 'absolute', top: 0, left: 0, width: size, height: size }}
        />
      ) : null}
    </View>
  )
}
