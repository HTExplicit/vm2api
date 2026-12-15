import { useState } from 'react'
import { reconcileDraft } from '@/lib/reconcile-draft'

/** Each policy tab is keyed by pool. Polling may replace the record while it is edited. */
export function usePoolPolicyDraft<T extends object>(
  incoming: T,
  mode: keyof T,
  dependent: readonly (keyof T)[]
) {
  const [state, setState] = useState(() => ({
    base: incoming,
    value: incoming,
  }))
  if (incoming !== state.base) {
    const modeChanged =
      state.base[mode] !== incoming[mode] ||
      state.base[mode] !== state.value[mode]
    setState({
      base: incoming,
      value: reconcileDraft(
        state.value,
        state.base,
        incoming,
        modeChanged ? [mode, ...dependent] : []
      ),
    })
  }

  function setField<K extends keyof T>(key: K, value: T[K]) {
    setState((current) => ({
      ...current,
      value: { ...current.value, [key]: value },
    }))
  }
  return [state.value, setField] as const
}
