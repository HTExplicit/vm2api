import { createStore } from 'zustand/vanilla'
import type {
  PelicanAccount,
  PelicanBatch,
  PelicanItem,
  PelicanResult,
} from './types'

type RunState = {
  batches: PelicanBatch[]
  ready: boolean
  running: boolean
  storageError: string | null
}

type History = {
  load: () => Promise<PelicanBatch[]>
  save: (batch: PelicanBatch) => Promise<void>
  clear: () => Promise<void>
}

type Request = (
  vmId: string,
  model: string,
  effort: string
) => Promise<PelicanResult>

type EditBatch = (batch: PelicanBatch) => PelicanBatch
type PendingSave = {
  first: PelicanBatch
  latest: PelicanBatch
  edits: EditBatch[]
}

/** A page-local batch runner. Only the history, never requests, survives reload. */
export class PelicanRuns {
  private store = createStore<RunState>(() => ({
    batches: [],
    ready: false,
    running: false,
    storageError: null,
  }))
  private pending?: PendingSave
  private loading?: Promise<void>
  private writes: Promise<void> = Promise.resolve()

  constructor(
    private request: Request,
    private history: History
  ) {}

  snapshot = this.store.getState
  subscribe = this.store.subscribe

  private storageFailure(error: unknown) {
    this.store.setState({
      storageError: `本地历史保存不可用：${error instanceof Error ? error.message : String(error)}。当前结果仍可查看和下载。`,
    })
  }

  load = () => {
    this.loading ??= this.history
      .load()
      .then((saved) => {
        const batches = saved.map((batch) => ({
          ...batch,
          results: batch.results.map((item): PelicanItem =>
            item.status === 'queued' || item.status === 'running'
              ? { ...item, status: 'interrupted' }
              : item
          ),
        }))
        this.store.setState({ batches, ready: true })
      })
      .catch((error: unknown) => {
        this.storageFailure(error)
        this.store.setState({ ready: true })
      })
    return this.loading
  }

  private write(operation: () => Promise<void>) {
    this.writes = this.writes.then(operation).catch((error: unknown) => {
      this.storageFailure(error)
    })
    return this.writes
  }

  private async persist(batch: PelicanBatch) {
    try {
      await this.history.save(batch)
      return true
    } catch (error) {
      this.storageFailure(error)
      return false
    }
  }

  private save(batch: PelicanBatch, edit?: EditBatch) {
    if (edit && this.pending?.latest.id === batch.id) {
      this.pending.latest = batch
      this.pending.edits.push(edit)
      return
    }
    const group: PendingSave = { first: batch, latest: batch, edits: [] }
    this.pending = group
    this.write(async () => {
      if (this.pending === group) this.pending = undefined
      if ((await this.persist(group.latest)) || !group.edits.length) return
      // Replay in order: an earlier snapshot may fit, or a transient error may
      // clear by the final retry. Keep edits rather than every full result array.
      let snapshot = group.first
      await this.persist(snapshot)
      for (const apply of group.edits) {
        snapshot = apply(snapshot)
        await this.persist(snapshot)
      }
    })
  }

  private update(batchId: string, itemId: string, patch: Partial<PelicanItem>) {
    const edit: EditBatch = (batch) => ({
      ...batch,
      results: batch.results.map((item) =>
        item.id === itemId ? { ...item, ...patch } : item
      ),
    })
    const batches = this.snapshot().batches.slice()
    const index = batches.findIndex((batch) => batch.id === batchId)
    batches[index] = edit(batches[index])
    this.save(batches[index], edit)
    this.store.setState({ batches, running: true })
  }

  start = (accounts: PelicanAccount[], model: string, effort: string) => {
    const { ready, running } = this.snapshot()
    if (!ready || running || !accounts.length || !model) return
    const batch: PelicanBatch = {
      id: crypto.randomUUID(),
      createdAt: Date.now(),
      model,
      reasoningEffort: effort,
      results: accounts.map((account) => ({
        ...account,
        id: crypto.randomUUID(),
        status: 'running',
      })),
    }
    this.save(batch)
    this.store.setState({
      batches: [batch, ...this.snapshot().batches],
      running: true,
    })
    void this.execute(batch, batch.results)
  }

  private async execute(batch: PelicanBatch, items: PelicanItem[]) {
    await Promise.all(
      items.map(async (item) => {
        let result: PelicanResult
        const started = Date.now()
        try {
          result = await this.request(
            item.vmId,
            batch.model,
            batch.reasoningEffort
          )
        } catch (error) {
          result = {
            ok: false,
            vm_id: item.vmId,
            model: batch.model,
            reasoning_effort: batch.reasoningEffort,
            text: null,
            duration_ms: Date.now() - started,
            error: {
              message: error instanceof Error ? error.message : String(error),
            },
          }
        }
        this.update(batch.id, item.id, {
          status: result.ok ? 'success' : 'error',
          result,
        })
      })
    )
    this.store.setState({ running: false })
  }

  retry = (batchId: string, itemId: string) => {
    if (this.snapshot().running) return
    const batch = this.snapshot().batches.find(
      (candidate) => candidate.id === batchId
    )
    const item = batch?.results.find((candidate) => candidate.id === itemId)
    if (
      !batch ||
      !item ||
      !['error', 'cancelled', 'interrupted'].includes(item.status)
    )
      return
    this.update(batchId, itemId, { status: 'running', result: undefined })
    void this.execute(batch, [item])
  }

  clear = async () => {
    if (!this.snapshot().ready) await this.load()
    if (this.snapshot().running) return
    // A retry replaces the batch object while retaining its id.
    const before = this.snapshot().batches
    this.pending = undefined
    return this.write(async () => {
      await this.history.clear()
      let batches = this.snapshot().batches
      if (batches === before) batches = []
      else {
        const cleared = new Set(before)
        batches = batches.filter((batch) => !cleared.has(batch))
      }
      this.store.setState({ batches, storageError: null })
    })
  }
}
