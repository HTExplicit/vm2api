import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import type { ApiKeyItem } from '../../web/src/types/panel-keys'
import type { SchedulerPool, SchedulerPoolDraft } from '../../web/src/types/panel-pools'
import type { Vm } from '../../web/src/types/panel-vm'
import { KeyLimitsDialog } from '../../web/src/features/keys/key-limits-dialog'
import { keyLimitsPayload, type KeyLimitsDraft } from '../../web/src/features/keys/key-payload'
import { PoolFormDialog } from '../../web/src/features/pools/pool-form-dialog'
import '../../web/src/styles/index.css'

type PanelState = {
  kind: 'key' | 'pool'
  mode: 'edit' | 'create'
  open: boolean
  pending: boolean
  vms: Vm[]
  key: ApiKeyItem | null
  pool: SchedulerPool | null
  defaults?: Partial<SchedulerPoolDraft>
}

const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
const root = createRoot(document.getElementById('root')!)
let state: PanelState = {
  kind: 'key',
  mode: 'edit',
  open: false,
  pending: false,
  vms: [],
  key: null,
  pool: null,
}
let result: Record<string, unknown> | null = null
const pools = [
  { id: 'p1', name: 'Pool one', enabled: true, provider_scope: 'openai', system_prompt_mode: 'passthrough' },
  { id: 'p2', name: 'Pool two', enabled: true, provider_scope: 'anthropic', system_prompt_mode: 'append', allowed_models: ['alpha', 'beta'] },
]
function onKey(draft: KeyLimitsDraft) {
  result = keyLimitsPayload(draft, state.mode, { isAdmin: true, vms: state.vms })
}
function render(patch: Partial<PanelState>) {
  state = { ...state, ...patch }
  const shared = {
    open: state.open,
    pending: state.pending,
    mode: state.mode,
    onOpenChange: (open: boolean) => render({ open }),
  }
  flushSync(() =>
    root.render(
      state.kind === 'key' ? (
        <KeyLimitsDialog
          {...shared}
          vmsReady
          pools={pools}
          initial={state.key}
          vms={state.vms}
          onSubmit={onKey}
        />
      ) : (
        <QueryClientProvider client={client}>
          <PoolFormDialog
            {...shared}
            {...(state.defaults ? { defaultOverrides: state.defaults } : {})}
            initial={state.pool}
            onSubmit={(data) => {
              result = data
            }}
          />
        </QueryClientProvider>
      ),
    ),
  )
}
Object.assign(window, { panelFixture: { render, flush: flushSync, result: () => result } })
render({})
