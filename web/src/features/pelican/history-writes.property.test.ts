import fc from 'fast-check'
import { setImmediate as turn } from 'node:timers/promises'
import { expect, it } from 'vitest'
import { PelicanRuns } from './runs'
import type { PelicanBatch, PelicanResult } from './types'

function gate() {
  let open!: () => void
  const promise = new Promise<void>((resolve) => {
    open = resolve
  })
  return { open, promise }
}

function result(vmId: string, ok = true): PelicanResult {
  return {
    vm_id: vmId,
    ok,
    text: vmId,
    model: 'm',
    reasoning_effort: 'high',
    duration_ms: 1,
  }
}

it('persists the newest writable snapshot in completion order while requests remain independent', async () => {
  const input = fc.array(
    fc.record({
      order: fc.nat(),
      succeeds: fc.boolean(),
      writable: fc.boolean(),
    }),
    { minLength: 2, maxLength: 12 }
  )
  await fc.assert(
    fc.asyncProperty(input, fc.boolean(), async (cases, transient) => {
      const accounts = cases.map((_, i) => ({
        vmId: String(i),
        vmName: String(i),
      }))
      const order = cases
        .map((_, i) => i)
        .sort((a, b) => cases[a].order - cases[b].order)
      const requests = cases.map(gate)
      const writing = gate()
      const release = gate()
      const writes: number[] = []
      const stored: PelicanBatch[] = []
      const snapshots: PelicanBatch[] = []
      const runner = new PelicanRuns(
        async (id) => {
          await requests[Number(id)].promise
          return result(id, cases[Number(id)].succeeds)
        },
        {
          load: async () => [],
          clear: async () => {},
          save: async (batch) => {
            const completed = batch.results.filter((item) => item.result).length
            writes.push(completed)
            if (!completed) {
              writing.open()
              await release.promise
            }
            if (transient && writes.length === 2 && completed === cases.length)
              throw Error('fixture temporary transaction failure')
            if (completed && !cases[completed - 1].writable)
              throw Error('fixture storage limit')
            stored.push(structuredClone(batch))
          },
        }
      )
      await runner.load()
      runner.start(accounts, 'm', 'high')
      await writing.promise
      snapshots.push(runner.snapshot().batches[0])
      for (const i of order) {
        requests[i].open()
        await turn()
        snapshots.push(runner.snapshot().batches[0])
      }
      await turn()
      expect(writes).toEqual([0])
      expect(runner.snapshot().running).toBe(false)
      expect(
        snapshots.map(
          (batch) => batch.results.filter((item) => item.result).length
        )
      ).toEqual(Array.from({ length: cases.length + 1 }, (_, i) => i))
      for (const [i, item] of runner.snapshot().batches[0].results.entries()) {
        expect(item.result).toEqual(result(String(i), cases[i].succeeds))
        expect(item.status).toBe(cases[i].succeeds ? 'success' : 'error')
      }
      release.open()
      await turn()
      const newest = cases.reduce(
        (n, item, i) => (item.writable ? i + 1 : n),
        0
      )
      expect(stored[stored.length - 1]).toEqual(snapshots[newest])
      if (!transient && newest === cases.length) {
        expect(writes).toEqual([0, newest])
      } else {
        expect(stored).toEqual(
          snapshots.filter((_, i) => !i || cases[i - 1].writable)
        )
      }
      expect(Boolean(runner.snapshot().storageError)).toBe(
        transient || newest < cases.length
      )
    }),
    {
      seed: 12504,
      numRuns: 80,
      examples: [
        [
          [
            { order: 0, succeeds: true, writable: true },
            { order: 1, succeeds: false, writable: true },
          ],
          false,
        ],
      ],
    }
  )
})

it('keeps queued saves on the correct side of clears and changes of batch', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.array(fc.constantFrom('a', 'b', 'clear'), {
        minLength: 1,
        maxLength: 14,
      }),
      async (ops) => {
        const old = ['a', 'b'].map((id): PelicanBatch => ({
          id,
          createdAt: 1,
          model: 'm',
          reasoningEffort: 'high',
          results: [{ id, vmId: id, vmName: id, status: 'error' }],
        }))
        const initial = gate()
        const saving = gate()
        const disk = new Map(old.map((batch) => [batch.id, batch]))
        const expected = new Map(disk)
        const deletes: Promise<void>[] = []
        const runner = new PelicanRuns(async (id) => result(id, false), {
          load: async () => old,
          save: async (batch) => {
            saving.open()
            await initial.promise
            disk.set(batch.id, structuredClone(batch))
          },
          clear: async () => {
            disk.clear()
          },
        })
        await runner.load()
        runner.retry('a', 'a')
        await saving.promise
        await turn()
        expected.set('a', runner.snapshot().batches[0])
        for (const op of ops) {
          if (op === 'clear') {
            expected.clear()
            deletes.push(runner.clear())
          } else {
            runner.retry(op, op)
            await turn()
            expected.set(
              op,
              runner.snapshot().batches.find((b) => b.id === op)!
            )
          }
        }
        initial.open()
        await Promise.all(deletes)
        await turn()
        expect(disk).toEqual(expected)
        expect(
          new Map(runner.snapshot().batches.map((b) => [b.id, b]))
        ).toEqual(expected)
      }
    ),
    {
      seed: 12505,
      numRuns: 40,
      examples: [[['a', 'clear', 'a']], [['a', 'b', 'a', 'clear', 'b']]],
    }
  )
})
