import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import fc from 'fast-check'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { localTestUrl, median, observeSlotFiles } from '../../../../scripts/benchmark-helpers.mjs'
import { DAY, HOUR, billingWindows, seedBilling } from '../../../../scripts/benchmark-billing-fixture.mjs'

test('2bce5d8b3 every benchmark uses both middle ranks without mutating the samples', () => {
  const values = fc.array(fc.integer({ min: -1000000, max: 1000000 }), { minLength: 1, maxLength: 60 })
  fc.assert(
    fc.property(values, (input) => {
      // Drop pairs of extrema to obtain the one or two central order statistics.
      const rest = input.slice()
      while (rest.length > 2) {
        rest.splice(rest.indexOf(Math.min(...rest)), 1)
        rest.splice(rest.indexOf(Math.max(...rest)), 1)
      }
      const value = rest.reduce((sum, item) => sum + item, 0) / rest.length
      assert.equal(median(Object.freeze(input)), value)
      assert.equal(median(input.slice().reverse()), value)
      assert.equal(median([...input, ...input]), value)
    }),
    { seed: 179024, numRuns: 256, examples: [[[1, 7]], [[3, 5, 5, 1]], [[42]]] },
  )
  assert.equal(median([Number.MAX_VALUE, Number.MAX_VALUE]), Number.MAX_VALUE)
  assert.equal(median([Number.MIN_VALUE, Number.MIN_VALUE]), Number.MIN_VALUE)
  for (const bad of [[], Array(2), [Infinity], [NaN, 0], [1, null], [undefined]]) assert.throws(() => median(bad))
})

test('the offline PostgreSQL fixture requires explicit loopback configuration before opening a database', () => {
  fc.assert(
    fc.property(
      fc.integer({ min: 1, max: 65535 }),
      fc.constantFrom('localhost', '127.0.0.1', '[::1]'),
      (port, host) => {
        const url = 'postgresql://' + host + ':' + port + '/fixture'
        assert.equal(localTestUrl(url), url)
        for (const other of [
          url.replace(host, 'example.invalid'),
          url.replace('postgresql', 'https'),
          url + '?host=example.invalid',
          url + '?HOSTADDR=example.invalid',
          url + '?service=external',
          '',
        ]) {
          assert.throws(() => localTestUrl(other), /local PostgreSQL/)
        }
      },
    ),
    { seed: 97206, numRuns: 30 },
  )
})

test('billing rows, slot reset windows and half-hour outcomes stay aligned for arbitrary fixture sizes', async () => {
  const now = Date.UTC(2026, 9, 26, 12)
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 1, max: 260 }),
      fc.integer({ min: 1, max: 44 }),
      fc.boolean(),
      async (count, slots, unpriced) => {
        const db = new DatabaseSync(':memory:')
        try {
          db.exec(`CREATE TABLE usage_logs(
          id TEXT PRIMARY KEY, request_id, created_at, log_mode, method, path, protocol, model, upstream_model,
          status, error_code, account_id, vm_id, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens,
          input_cost, output_cost, cache_read_cost, cache_creation_cost, total_cost, pricing_model)`)
          const windows = billingWindows(slots, now)
          const stats = await seedBilling({ db }, count, slots, now, { includeUnpriced: unpriced })
          const records = db.prepare('SELECT * FROM usage_logs ORDER BY rowid').all()
          assert.equal(records.length, count)
          const expected = new Map()
          for (const [i, row] of records.entries()) {
            const slot = windows[i % slots]
            assert.equal(row.vm_id, slot.vm_id)
            assert.equal(row.account_id, slot.account_id)
            assert.equal(Date.parse(slot.reset_5h) - now, (1 + ((i % slots) % 4)) * HOUR)
            assert.equal(Date.parse(slot.reset_7d) - now, (1 + ((i % slots) % 5)) * DAY)
            assert.equal(row.pricing_model, unpriced && i % 101 === 0 ? 'unpriced' : 'fixture-priced')
            const elapsed = now - Date.parse(row.created_at)
            if (elapsed > DAY) continue
            const key = row.account_id + '\0' + row.vm_id
            if (!expected.has(key))
              expected.set(
                key,
                Array.from({ length: 48 }, () => [0, 0]),
              )
            const bucket = Math.max(0, Math.ceil(elapsed / (30 * 60000)) - 1)
            expected.get(key)[47 - bucket][row.status >= 500 ? 1 : 0]++
          }
          assert.deepEqual(stats, expected)
        } finally {
          db.close()
        }
      },
    ),
    {
      seed: 385254,
      numRuns: 36,
      examples: [
        [1, 8, true],
        [260, 1, false],
      ],
    },
  )
})

test('slot I/O counts paths and live descriptors once and excludes handles reused outside the fixture', (t) => {
  const parent = fs.realpathSync(os.tmpdir())
  const root = fs.mkdtempSync(path.join(parent, 'bench-counter-'))
  const dir = path.join(root, 'vms')
  fs.mkdirSync(dir)
  t.after(() => {
    assert.equal(fs.realpathSync(root), root)
    assert.equal(path.dirname(root), parent)
    fs.rmSync(root, { recursive: true })
  })
  const inside = path.join(dir, 'slot')
  const outside = path.join(root, 'vms-other')
  const calls = []
  const write = fs.writeFileSync
  const restore = observeSlotFiles(dir, (op, file) => calls.push([op, file]))
  try {
    fc.assert(
      fc.property(
        fc.array(fc.tuple(fc.boolean(), fc.boolean(), fc.boolean()), { minLength: 2, maxLength: 18 }),
        (ops) => {
          calls.length = 0
          let expected = 0
          for (const [inScope, handle, url] of ops) {
            const file = inScope ? inside : outside
            const target = url ? pathToFileURL(file) : file
            if (handle) {
              const fd = fs.openSync(target, 'w')
              try {
                fs.writeFileSync(fd, 'sample')
              } finally {
                fs.closeSync(fd)
              }
              const reader = fs.openSync(target, 'r')
              try {
                assert.equal(fs.readFileSync(reader, 'utf8'), 'sample')
              } finally {
                fs.closeSync(reader)
              }
            } else {
              fs.writeFileSync(target, 'sample')
              assert.equal(fs.readFileSync(target, 'utf8'), 'sample')
            }
            if (inScope) expected++
          }
          assert.ok(calls.every(([, file]) => file === inside))
          for (const method of ['writeFileSync', 'readFileSync'])
            assert.equal(calls.filter(([op]) => op === method).length, expected)
        },
      ),
      {
        seed: 732641,
        numRuns: 24,
        examples: [
          [
            [
              [true, true, false],
              [false, true, false],
              [true, false, true],
            ],
          ],
        ],
      },
    )
  } finally {
    restore()
  }
  assert.strictEqual(fs.writeFileSync, write)
})
