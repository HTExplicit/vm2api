import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import fc from 'fast-check'
import { codexAccountStatus, isCodexSlotReady, pickCodexSlots } from '../../src/lib/pool/codex-slot-pool.mjs'
import { reloadSlotReady } from '../../src/lib/vm/slot-runtime.mjs'

test('fork 778e978e1: a persisted authentication block follows the bound account through both default and pinned selection', () => {
  const sources = ['quota', 'inference', 'subscription', 'search', 'images', 'catalog', 'oauth_refresh']
  fc.assert(
    fc.property(
      fc.array(
        fc.record({
          blocked: fc.boolean(),
          currentOwner: fc.boolean(),
          source: fc.constantFrom(...sources),
        }),
        { minLength: 1, maxLength: 12 },
      ),
      (rows) => {
        const slots = rows.map(({ blocked, currentOwner, source }, i) => ({
          id: 'slot-' + i,
          platform: 'openai',
          family: 'codex',
          status: 'running',
          schedulable: true,
          has_token: true,
          codex: {
            chatgpt_account_id: 'current-' + i,
            auth_block: blocked
              ? {
                  account_id: (currentOwner ? 'current-' : 'old-') + i,
                  reason: 'credential_blocked',
                  status: 401,
                  source,
                }
              : null,
          },
        }))
        const before = structuredClone(slots)
        const listed = new Set(pickCodexSlots(slots).ids)
        for (const [i, vm] of slots.entries()) {
          const blocked = rows[i].blocked && rows[i].currentOwner
          assert.equal(isCodexSlotReady(vm), !blocked)
          assert.equal(listed.has(vm.id), !blocked)
          const pinned = pickCodexSlots(slots, { pin: vm.id })
          assert.deepEqual(pinned.ids, blocked ? [] : [vm.id])
          if (blocked) {
            assert.equal(pinned.error, 'credential_blocked')
            assert.equal(codexAccountStatus(vm), 'error')
          }
        }
        assert.deepEqual(slots, before)
      },
    ),
    { seed: 778, numRuns: 100 },
  )
})

test('fork de883caba: a skipped startup reload preserves the complete slot record and leaves its existing kernel alone', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'slot-reload-guard-'))
  t.after(() => fs.rmSync(root, { recursive: true }))
  const dir = path.join(root, 'vms')
  fs.mkdirSync(dir)
  await fc.assert(
    fc.asyncProperty(fc.boolean(), fc.nat(300), fc.string({ maxLength: 40 }), async (off, revision, marker) => {
      const vm = {
        id: 'slot-stays',
        platform: 'openai',
        family: 'codex',
        status: 'running',
        runtime: { type: 'docker', revision },
        schedulable: !off,
        schedule_off: off,
        marker,
      }
      const filename = path.join(dir, vm.id + '.json')
      const original = JSON.stringify(vm, null, 2)
      fs.writeFileSync(filename, original)
      const skipped = {
        ok: true,
        skipped: true,
        action: 'skipped',
        reason: 'slot_intent_changed',
        runtime: { type: 'docker', revision: revision + 1 },
      }
      const calls = []
      const result = await reloadSlotReady(vm, root, {
        startupRecoveryCheck: () => null,
        ops: {
          reloadSlot: async () => {
            calls.push('reload')
            return skipped
          },
          stopCodexKernelAndWait: async () => {
            calls.push('stop')
            return { ok: true }
          },
          writeCodexKernelConfig: () => calls.push('config'),
          ensureCodexKernel: async () => {
            calls.push('kernel')
            return { ok: true }
          },
        },
      })
      assert.deepEqual(calls, ['reload'])
      assert.equal(fs.readFileSync(filename, 'utf8'), original)
      assert.deepEqual(result, skipped)
    }),
    { seed: 883, numRuns: 48 },
  )
})
