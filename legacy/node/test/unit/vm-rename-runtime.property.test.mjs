import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import fc from 'fast-check'
import { renameVmId } from '../../src/lib/vm/vm-rename.mjs'

test('fork 43edb2f83 discards old runtime addresses and preserves the stopped slot configuration', () => {
  const addresses = [
    'container',
    'hostname',
    'pid',
    'ip',
    'started_at',
    'user',
    'worker_run_dir',
    'worker_socket',
    'worker_token_file',
    'kernel_socket',
    'codex_kernel_socket',
  ]
  fc.assert(
    fc.property(fc.subarray(addresses), fc.record({ memory: fc.nat(8192), tag: fc.string() }), (keys, config) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rename-runtime-'))
      try {
        const dir = path.join(root, 'vms')
        fs.mkdirSync(dir)
        const runtime = { stopped: true, config, ...Object.fromEntries(keys.map((key) => [key, 'source-runtime'])) }
        fs.writeFileSync(
          path.join(dir, 'source.json'),
          JSON.stringify({ id: 'source', status: 'stopped', name: 'display', runtime }),
        )
        const result = renameVmId(root, 'source', 'dest')
        assert.equal(result.ok, true)
        const moved = JSON.parse(fs.readFileSync(path.join(dir, 'dest.json')))
        assert.deepEqual(moved.runtime, { stopped: true, config: { memory: config.memory, tag: config.tag } })
        assert.equal(moved.name, 'display')
        assert.equal(fs.existsSync(path.join(dir, 'source.json')), false)
      } finally {
        fs.rmSync(root, { recursive: true })
      }
    }),
    {
      seed: 1263005,
      numRuns: 26,
      examples: [
        [['hostname'], { memory: 0, tag: '' }],
        [addresses, { memory: 64, tag: 'old' }],
      ],
    },
  )
})
