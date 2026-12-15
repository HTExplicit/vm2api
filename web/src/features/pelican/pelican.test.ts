import fc from 'fast-check'
import { describe, expect, it, vi } from 'vitest'
import { extractPelicanHtml } from './output'
import { PelicanRuns } from './runs'
import {
  batchSummary,
  type PelicanBatch,
  type PelicanItem,
  type PelicanResult,
} from './types'

const success = (vmId: string): PelicanResult => ({
  ok: true,
  vm_id: vmId,
  model: 'gpt-test',
  reasoning_effort: 'medium',
  text: '<html><body>pelican</body></html>',
  duration_ms: 12,
})

function gate() {
  let release!: () => void
  const promise = new Promise<void>((resolve) => {
    release = resolve
  })
  return { promise, release }
}

it('keeps new and retried batches that overlap a pending history clear, including if storage fails', async () => {
  const turn = () => new Promise<void>((resolve) => setTimeout(resolve, 0))
  const options = fc.record({
    retry: fc.boolean(),
    waitForDelete: fc.boolean(),
    finishFirst: fc.boolean(),
    failClear: fc.boolean(),
    accountCount: fc.integer({ min: 1, max: 4 }),
  })
  await fc.assert(
    fc.asyncProperty(
      options,
      async ({
        retry,
        waitForDelete,
        finishFirst,
        failClear,
        accountCount,
      }) => {
        const old = ['old-a', 'old-b'].map((id): PelicanBatch => ({
          id,
          createdAt: 1,
          model: 'test',
          reasoningEffort: 'high',
          results: [{ id, vmId: id, vmName: id, status: 'cancelled' }],
        }))
        const disk = new Map(old.map((batch) => [batch.id, batch]))
        const entered = gate(),
          deletion = gate(),
          request = gate()
        const runner = new PelicanRuns(
          async (vmId) => {
            await request.promise
            return success(vmId)
          },
          {
            load: async () => [...disk.values()],
            save: async (batch) => {
              disk.set(batch.id, structuredClone(batch))
            },
            clear: async () => {
              entered.release()
              await deletion.promise
              if (failClear) throw Error('fixture write failed')
              disk.clear()
            },
          }
        )
        await runner.load()
        const clearing = runner.clear()
        if (waitForDelete) await entered.promise
        if (retry) runner.retry('old-a', 'old-a')
        else
          runner.start(
            Array.from({ length: accountCount }, (_, i) => ({
              vmId: String(i),
              vmName: String(i),
            })),
            'test',
            'high'
          )
        const id = runner.snapshot().batches[0].id
        if (finishFirst) {
          request.release()
          await turn()
        }
        deletion.release()
        await clearing
        request.release()
        await turn()
        const { batches, running, storageError } = runner.snapshot()
        const expected = [
          ...new Set([id, ...(failClear ? old.map((b) => b.id) : [])]),
        ].sort()
        expect(running).toBe(false)
        expect(batches.map((b) => b.id).sort()).toEqual(expected)
        expect([...disk.keys()].sort()).toEqual(expected)
        expect(Boolean(storageError)).toBe(failClear)
        const latest = batches.find((b) => b.id === id)!
        expect(latest.results.every((item) => item.status === 'success')).toBe(
          true
        )
        expect(disk.get(id)).toEqual(latest)
      }
    ),
    { seed: 12502, numRuns: 64 }
  )
})

it('summarizes arbitrary restored and live statuses in display order, counting unsent items together', () => {
  const states = fc.constantFrom<PelicanItem['status']>(
    'queued',
    'running',
    'success',
    'error',
    'cancelled',
    'interrupted'
  )
  fc.assert(
    fc.property(fc.array(states), (statuses) => {
      const results = statuses.map((status, i) => ({
        id: String(i),
        vmId: String(i),
        vmName: '',
        status,
      }))
      const count = (...allowed: PelicanItem['status'][]) =>
        statuses.filter((s) => allowed.includes(s)).length
      const counts = [
        [count('running'), '生成中'],
        [count('error'), '失败'],
        [count('queued', 'cancelled'), '未发送'],
        [count('interrupted'), '结果未知'],
      ] as const
      expect(
        batchSummary({
          id: 'test',
          createdAt: 0,
          model: 'm',
          reasoningEffort: 'low',
          results,
        })
      ).toBe(
        [
          `${count('success')} / ${results.length} 已完成`,
          ...counts.filter(([n]) => n > 0).map(([n, label]) => `${n} ${label}`),
        ].join(' · ')
      )
    }),
    { seed: 12506, numRuns: 80 }
  )
})

describe('pelican results', () => {
  it('extracts full documents and SVG without treating prose as a preview', () => {
    const html = '<!doctype html><html><body><svg></svg></body></html>'
    expect(extractPelicanHtml(`作品：\n\n\`\`\`html\n${html}\n\`\`\``)).toBe(
      html
    )
    expect(extractPelicanHtml(html)).toBe(html)
    expect(
      extractPelicanHtml('```svg\n<svg viewBox="0 0 960 600"></svg>\n```')
    ).toContain('<html>')
    expect(extractPelicanHtml('没有生成代码')).toBeNull()
  })

  it('dispatches every selected account immediately and keeps failures independent', async () => {
    const pending: {
      resolve: (result: PelicanResult) => void
      reject: (error: Error) => void
    }[] = []
    const request = vi.fn(
      (vmId: string) =>
        new Promise<PelicanResult>((resolve, reject) => {
          pending.push({
            resolve: (result) => resolve({ ...result, vm_id: vmId }),
            reject,
          })
        })
    )
    const runner = new PelicanRuns(request, {
      load: async () => [],
      save: async () => {},
      clear: async () => {},
    })
    await runner.load()
    runner.start(
      ['a', 'b', 'c', 'd'].map((vmId) => ({ vmId, vmName: vmId })),
      'gpt-test',
      'medium'
    )
    expect(request.mock.calls.map(([vmId]) => vmId)).toEqual([
      'a',
      'b',
      'c',
      'd',
    ])
    expect(
      runner
        .snapshot()
        .batches[0].results.every((item) => item.status === 'running')
    ).toBe(true)
    pending[0].reject(new Error('受限'))
    pending[3].resolve(success('d'))
    await vi.waitFor(() =>
      expect(
        runner.snapshot().batches[0].results.map((item) => item.status)
      ).toEqual(['error', 'running', 'running', 'success'])
    )
    pending[1].resolve(success('b'))
    pending[2].resolve(success('c'))
    await vi.waitFor(() => expect(runner.snapshot().running).toBe(false))
    expect(
      runner
        .snapshot()
        .batches[0].results.map((item) => [item.vmId, item.status])
    ).toEqual([
      ['a', 'error'],
      ['b', 'success'],
      ['c', 'success'],
      ['d', 'success'],
    ])
    const failed = runner.snapshot().batches[0]
    runner.retry(failed.id, failed.results[0].id)
    expect(request).toHaveBeenCalledTimes(5)
    pending[4].resolve(success('a'))
    await vi.waitFor(() => expect(runner.snapshot().running).toBe(false))
    expect(
      runner
        .snapshot()
        .batches[0].results.every((item) => item.status === 'success')
    ).toBe(true)
  })

  it('restores legacy unfinished records without sending requests and clears persisted history', async () => {
    let saved: PelicanBatch[] = [
      {
        id: 'old-batch',
        createdAt: 1,
        model: 'gpt-test',
        reasoningEffort: 'high',
        results: [
          { id: 'a', vmId: 'a', vmName: 'a', status: 'running' },
          { id: 'b', vmId: 'b', vmName: 'b', status: 'queued' },
          { id: 'c', vmId: 'c', vmName: 'c', status: 'cancelled' },
          {
            id: 'd',
            vmId: 'd',
            vmName: 'd',
            status: 'success',
            result: success('d'),
          },
        ],
      },
    ]
    const request = vi.fn(async (vmId: string) => success(vmId))
    const history = {
      load: async () => saved,
      save: async (batch: PelicanBatch) => {
        saved = [structuredClone(batch)]
      },
      clear: vi.fn(async () => {
        saved = []
      }),
    }
    const restored = new PelicanRuns(request, history)
    await restored.load()
    expect(
      restored.snapshot().batches[0].results.map((item) => item.status)
    ).toEqual(['interrupted', 'interrupted', 'cancelled', 'success'])
    expect(request).not.toHaveBeenCalled()
    await restored.clear()
    expect(history.clear).toHaveBeenCalledOnce()
    expect(restored.snapshot().batches).toEqual([])
    expect(saved).toEqual([])
  })
})
