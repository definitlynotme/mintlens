import Ionicons from '@expo/vector-icons/Ionicons'
import { useQuery } from '@tanstack/react-query'
import { useLocalSearchParams, useRouter } from 'expo-router'
import { useEffect, useRef } from 'react'
import { ActivityIndicator, ScrollView, StyleSheet, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import { Screen, ScreenHeader } from '@/components/screen'
import { Button, Card, StateView, Txt, type IconName } from '@/components/ui'
import { api } from '@/lib/api/client'
import { describeError } from '@/lib/errors'
import { decodeSharedText, destinationFor, hrefFor, type Destination } from '@/lib/extract'
import { shortAddress } from '@/lib/format'
import { alpha, colors, space } from '@/lib/theme'

const first = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value) ?? ''

/** What the landing screen says while it hands the shared text over. */
function handoverOf(destination: Destination): { icon: IconName; message: string; title: string } {
  if (destination.kind === 'wallet')
    return { icon: 'wallet', message: 'Opening the wallet audit…', title: 'Wallet found' }
  if (destination.kind === 'search')
    return { icon: 'search', message: `Searching for “${destination.value}”…`, title: 'Searching MintLens' }
  if (destination.kind === 'token' && destination.via === 'pool')
    return { icon: 'git-network', message: 'Finding the token this pool trades…', title: 'Pool link found' }
  return { icon: 'scan', message: 'Opening the verdict…', title: 'Token found' }
}

/**
 * Landing screen for Android's share sheet and text-selection menu ("X-Ray with MintLens").
 * One token in the text → straight to its verdict. An X/Twitter post link (which Android's X app
 * shares without the post body) → fetch the post text through the MintLens API, then extract and route.
 */
export default function ShareScreen() {
  const router = useRouter()
  const insets = useSafeAreaInsets()
  const params = useLocalSearchParams<{ text?: string; text64?: string }>()
  // The share intent sends base64url (`text64`) so "&" and "#" survive; `text` still works for plain links.
  const encoded = first(params.text64)
  const text = (encoded ? decodeSharedText(encoded) : null) ?? first(params.text)
  const initial = destinationFor(text)
  const postUrl = initial?.kind === 'post' ? initial.value : null

  const postQuery = useQuery({
    queryKey: ['resolve-post', postUrl],
    queryFn: ({ signal }) => api.resolvePost(postUrl as string, signal),
    enabled: Boolean(postUrl),
    staleTime: 5 * 60_000,
    retry: false,
  })

  const resolvedFromPost = postQuery.data ? destinationFor(postQuery.data.text) : null
  const destination = postUrl
    ? resolvedFromPost && resolvedFromPost.kind !== 'post'
      ? resolvedFromPost
      : null
    : initial
  const choices = destination?.kind === 'token' ? destination.choices : undefined
  const forwarded = useRef<string | null>(null)
  const forwardKey = postUrl ? `${postUrl}:${postQuery.data?.text ?? ''}` : text

  useEffect(() => {
    if (!destination || destination.kind === 'post' || choices || forwarded.current === forwardKey) return
    forwarded.current = forwardKey
    router.replace(hrefFor(destination))
  }, [choices, destination, forwardKey, router])

  const resolvingPost = Boolean(postUrl && (postQuery.isPending || postQuery.isFetching) && !postQuery.data)
  const postFailed = Boolean(postUrl && postQuery.isError && !postQuery.data)
  const handover = destination && destination.kind !== 'post' && !choices ? handoverOf(destination) : null
  const displayText = postQuery.data?.text ?? text

  return (
    <Screen>
      <ScreenHeader onBack={() => router.dismissTo('/')} title="Shared to MintLens" />
      <ScrollView
        contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + space.xxl }]}
        showsVerticalScrollIndicator={false}
      >
        {resolvingPost ? (
          <View style={{ gap: space.md }}>
            <StateView
              icon="chatbox-ellipses"
              message="Fetching the X post text to look for a Solana contract address, pool link or $ticker."
              title="Reading X post…"
              tone={colors.mint}
            />
            <ActivityIndicator color={colors.mint} />
          </View>
        ) : choices ? (
          <>
            <Txt variant="body">
              {postQuery.data?.author ? `${postQuery.data.author}'s post` : 'This text'} mentions {choices.length}{' '}
              addresses. Which one do you want to X-Ray?
            </Txt>
            {choices.map((mint) => (
              <Card
                key={mint}
                onPress={() => router.replace({ pathname: '/token/[mint]', params: { mint } })}
                style={styles.option}
              >
                <View style={styles.optionIcon}>
                  <Ionicons color={colors.mint} name="scan" size={18} />
                </View>
                <Txt style={{ flex: 1 }} variant="mono">
                  {shortAddress(mint, 12)}
                </Txt>
                <Ionicons color={colors.mint} name="arrow-forward" size={18} />
              </Card>
            ))}
          </>
        ) : handover ? (
          <StateView icon={handover.icon} message={handover.message} title={handover.title} tone={colors.mint} />
        ) : postFailed ? (
          <>
            <StateView
              actionIcon="refresh"
              actionLabel="Try again"
              icon="cloud-offline"
              message={describeError(postQuery.error).message}
              onAction={() => void postQuery.refetch()}
              title="Could not read that X post"
              tone={colors.caution}
            />
            <Button
              full
              icon="search"
              label="Search in MintLens"
              onPress={() => router.dismissTo('/')}
              size="lg"
              variant="secondary"
            />
          </>
        ) : (
          <>
            <StateView
              icon="help-circle"
              message={
                postQuery.data
                  ? 'That X post did not contain a Solana token address, a pool link, a .skr name or a $ticker.'
                  : 'MintLens looks for a Solana token address, a .skr name, a $ticker or an X post link in what you share.'
              }
              title="Nothing to X-Ray in that"
            />
            {displayText ? (
              <Card>
                <Txt variant="label">
                  {postQuery.data?.author ? `Post by ${postQuery.data.author}` : 'What was shared'}
                </Txt>
                <Txt numberOfLines={8} style={{ marginTop: 6 }} variant="small">
                  {displayText}
                </Txt>
              </Card>
            ) : null}
            <Button
              full
              icon="search"
              label="Search in MintLens"
              // The search box opens with what was shared, ready to edit. dismissTo returns to a Lens that is
              // already open (a warm start) instead of stacking a second one; on a cold start it replaces.
              onPress={() =>
                router.dismissTo(
                  displayText.trim() ? { pathname: '/', params: { q: displayText.trim().slice(0, 120) } } : '/',
                )
              }
              size="lg"
            />
          </>
        )}
      </ScrollView>
    </Screen>
  )
}

const styles = StyleSheet.create({
  content: { paddingHorizontal: space.lg, gap: space.md },
  option: { flexDirection: 'row', alignItems: 'center', gap: space.md },
  optionIcon: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: alpha(colors.mint, 0.12),
  },
})
