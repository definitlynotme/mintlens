import * as Linking from 'expo-linking'
import { useToast } from 'heroui-native/toast'

import { describeError, isSystemCancel, isWalletDeclined } from '@/lib/errors'
import { haptic } from '@/lib/haptics'

/** The action that goes with a {@link Problem} whose `batterySettings` is set. */
export const APP_SETTINGS_LABEL = 'App settings'

/**
 * MintLens' page in the system settings, where its battery limits are lifted ("Battery saver" on Xiaomi phones,
 * "App battery usage" on most others).
 */
export function openAppSettings(): void {
  Linking.openSettings().catch(() => undefined)
}

/** Toasts with one voice: short label, optional detail, a matching haptic. */
export function useNotify() {
  const { toast } = useToast()

  function success(label: string, description?: string) {
    haptic.success()
    toast.show({ label, description, variant: 'success', placement: 'top', duration: 3500 })
  }

  function info(label: string, description?: string) {
    toast.show({ label, description, variant: 'default', placement: 'top', duration: 3500 })
  }

  function warning(label: string, description?: string) {
    haptic.warning()
    toast.show({ label, description, variant: 'warning', placement: 'top', duration: 5000 })
  }

  /** Shows a failure. Wallet declines and system cancellations are reported clearly and distinctly. */
  function failure(error: unknown, fallbackTitle?: string) {
    const problem = describeError(error)
    if (isWalletDeclined(error)) {
      toast.show({
        label: problem.title,
        description: problem.message,
        variant: 'warning',
        placement: 'top',
        duration: 3500,
      })
      return
    }
    if (isSystemCancel(error)) {
      toast.show({
        label: problem.title,
        description: problem.message,
        variant: 'default',
        placement: 'top',
        duration: 2500,
      })
      return
    }
    if (problem.batterySettings) {
      // The phone may have paused MintLens while the wallet was open: say so, and where to stop it happening again.
      haptic.warning()
      toast.show({
        label: problem.title,
        description: problem.message,
        variant: 'warning',
        placement: 'top',
        duration: 10_000,
        actionLabel: APP_SETTINGS_LABEL,
        onActionPress: ({ hide }) => {
          hide()
          openAppSettings()
        },
      })
      return
    }
    haptic.error()
    toast.show({
      label: fallbackTitle ?? problem.title,
      description: problem.message,
      variant: 'danger',
      placement: 'top',
      duration: 6000,
    })
  }

  return { success, info, warning, failure }
}
