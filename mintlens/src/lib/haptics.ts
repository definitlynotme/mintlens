import * as Haptics from 'expo-haptics'

import type { RiskVerdict } from '@/lib/api/contract'

function fire(work: Promise<void>): void {
  work.catch(() => undefined)
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

export const haptic = {
  tap: () => fire(Haptics.selectionAsync()),
  light: () => fire(Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)),
  medium: () => fire(Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium)),
  heavy: () => fire(Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Heavy)),
  success: () => fire(Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success)),
  warning: () => fire(Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning)),
  error: () => fire(Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error)),
}

/**
 * The verdict is something you can feel in your pocket, before you read a word:
 *   low risk → one soft confirmation
 *   caution  → a double warning buzz
 *   high risk → an error buzz followed by three heavy knocks
 */
export async function verdictHaptic(verdict: RiskVerdict): Promise<void> {
  try {
    if (verdict === 'SAFE') {
      await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success)
      return
    }
    if (verdict === 'CAUTION') {
      await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning)
      return
    }
    if (verdict === 'DANGER') {
      await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error)
      for (let i = 0; i < 3; i++) {
        await wait(110)
        await Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Heavy)
      }
      return
    }
    await Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)
  } catch {
    // Haptics are a nicety; devices without a vibrator simply stay silent.
  }
}
