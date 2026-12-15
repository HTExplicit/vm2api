import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { buildUsage } from '../../src/lib/admin/panel-api.mjs'

test('billing history labels use the earliest exact identity and consult the slot only for a missing account ID', () => {
  const cfg = { paths: {} }
  const identity = fc.constantFrom(null, undefined, '', 0, NaN, 'current', 'previous', 'vm', '__proto__', 'constructor')
  const record = fc.record({ account_id: identity, vm_id: identity })
  fc.assert(
    fc.property(fc.array(record, { maxLength: 24 }), fc.array(record, { maxLength: 22 }), (inventory, billed) => {
      const accounts = inventory.map((row, i) => ({ ...row, email: 'source-' + i + '@example.test' }))
      const rows = billed.map((row, i) => ({ ...row, email: 'logged-' + i + '@example.test' }))
      const billing = { accounts: rows }
      for (const order of [accounts, accounts.slice().reverse()]) {
        const data = buildUsage({ cfg, accountQuota: {}, snap: { accounts: order }, listed: [], billing }).data
        const expected = rows.map((row) => ({
          ...row,
          email:
            order.find((a) => (row.account_id ? a.account_id === row.account_id : a.vm_id === row.vm_id))?.email ||
            row.email,
        }))
        assert.deepEqual(data.billing.accounts, expected)
      }
    }),
    { seed: 8808, numRuns: 40, includeErrorInReport: true },
  )
  const size = 80
  let idReads = 0
  const accounts = Array.from({ length: size }, (_, i) => ({
    get account_id() {
      idReads++
      return 'acct-' + i
    },
    vm_id: 'old-slot-' + i,
  }))
  const rows = Array.from({ length: size }, (_, i) => ({ account_id: 'acct-' + (size - 1 - i) }))
  buildUsage({ cfg, accountQuota: {}, snap: { accounts }, listed: [], billing: { accounts: rows } })
  assert.ok(idReads <= size, 'billing label ID reads: ' + idReads)
})
