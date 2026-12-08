import { useToast } from 'heroui-native/toast'

import { describeError, isUserCancel } from '@/lib/errors'
import { haptic } from '@/lib/haptics'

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

  /** Shows a failure. Wallet prompts the user dismissed are reported quietly. */
  function failure(error: unknown, fallbackTitle?: string) {
    const problem = describeError(error)
    if (isUserCancel(error)) {
      toast.show({
        label: problem.title,
        description: problem.message,
        variant: 'default',
        placement: 'top',
        duration: 2500,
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
