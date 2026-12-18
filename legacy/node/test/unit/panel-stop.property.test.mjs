import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import fc from 'fast-check'
import { createPanelHandler } from '../../src/lib/admin/panel-routes.mjs'

test('upstream f023317ed a confirmed stop retains concurrent slot edits and clears stale runtime liveness', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-stop-'))
  t.after(() => fs.rmSync(root, { recursive: true }))
  fs.mkdirSync(path.join(root, 'vms'))
  const id = 'vm-01'
  const file = path.join(root, 'vms', id + '.json')
  const read = () => JSON.parse(fs.readFileSync(file, 'utf8'))
  const save = (row) => fs.writeFileSync(file, JSON.stringify(row))
  await fc.assert(
    fc.asyncProperty(
      fc.boolean(),
      fc.boolean(),
      fc.string(),
      fc.nat(1_000_000),
      async (existing, report, note, pid) => {
        const runtime = { type: 'docker', stopped: false, pid: pid + 1, ip: '127.0.0.1', marker: note }
        const vm = { id, status: 'running', ...(existing ? { runtime } : {}) }
        save(vm)
        const response = {}
        const handler = createPanelHandler({
          cfg: { paths: { project: root } },
          requireAuth(req) {
            req.apiKeyKind = 'master'
            return true
          },
          json(_res, status, body) {
            Object.assign(response, { status, body })
            return true
          },
          kernelPolicyOps: {
            stopSlot: async () => {
              save({ ...read(), note })
              return { ok: true, ...(report ? { runtime: { pid: pid + 2, stopped: false, revision: pid } } : {}) }
            },
          },
        })
        await handler({ method: 'POST', headers: {} }, {}, new URL('http://localhost/api/panel/vms/vm-01/stop'))
        assert.equal(response.status, 200)
        const saved = read()
        assert.equal(saved.status, 'stopped')
        assert.equal(saved.note, note)
        assert.equal(saved.schedule_off, true)
        assert.equal(saved.runtime?.stopped, existing || report ? true : undefined)
        if (existing || report) {
          assert.equal(saved.runtime.pid, null)
          assert.equal(saved.runtime.ip, null)
        }
        if (existing) assert.equal(saved.runtime.marker, note)
        if (report) assert.equal(saved.runtime.revision, pid)
      },
    ),
    {
      seed: 230317,
      numRuns: 44,
      examples: [
        [true, false, 'keep', 100],
        [false, true, '', 101],
        [true, true, 'updated', 50],
      ],
    },
  )
})
