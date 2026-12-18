import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import fc from 'fast-check'

const run = promisify(execFile)
const fixture = fileURLToPath(new URL('../../../../test/fixtures/kernel-log-owner.mjs', import.meta.url))
const message = fc
  .array(fc.constantFrom('a', ' ', '\n', '\u0000', '你', '🙂', 'é'), { maxLength: 14 })
  .map((s) => s.join(''))

test('fork ec0e20bc0: capture retains both pipes through EOF and a held process handle retains the exit record', async () => {
  await fc.assert(
    fc.asyncProperty(
      message,
      message,
      fc.integer({ min: 1, max: 7 }),
      fc.integer({ min: 0, max: 5 }),
      fc.boolean(),
      async (stdout, stderr, width, exitCode, pipesOnly) => {
        const input = JSON.stringify({ stdout, stderr, width, exitCode })
        const { stdout: log } = await run(process.execPath, [fixture, pipesOnly ? 'pipes-only' : 'owner', input], {
          timeout: 10000,
          windowsHide: true,
        })
        const records = log
          .trimEnd()
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line))
        assert.equal(records[0]?.event, 'codex_kernel_started')
        const { kernelRunId, pid } = records[0]
        assert.match(kernelRunId, /^[0-9a-f-]{36}$/)
        assert.ok(pid > 0)
        assert.ok(records.every((r) => r.kernelRunId === kernelRunId && r.pid === pid))
        if (!pipesOnly || records.at(-1).event === 'codex_kernel_exited') {
          assert.deepEqual(records.pop(), {
            event: 'codex_kernel_exited',
            kernelRunId,
            pid,
            code: exitCode,
            signal: null,
          })
        }
        const captured = { stdout: '', stderr: '' }
        for (const record of records.slice(1)) {
          assert.equal(record.event, 'codex_kernel_output')
          assert.ok(Object.hasOwn(captured, record.stream))
          captured[record.stream] += record.message
        }
        assert.deepEqual(captured, { stdout, stderr })
      },
    ),
    {
      seed: 1250206,
      numRuns: 14,
      examples: [
        ['🙂你', 'é\n', 1, 3, true],
        ['你', 'é\n', 1, 2, false],
        ['', '', 2, 0, false],
      ],
    },
  )
})
