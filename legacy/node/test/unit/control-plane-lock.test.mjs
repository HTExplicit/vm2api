import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import fc from 'fast-check'
import { startGateway } from '../harness.mjs'

async function startOwner(project, env) {
  const gateway = await startGateway({ project, readyMs: 20_000, isolateProcessGroup: true, env })
  const { child } = gateway
  // Simulate an abrupt container loss. SIGKILL on Node alone strands its
  // scheduler and bypasses the cleanup that would run on SIGTERM.
  const crash = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return
    assert.ok(child.pid > 1)
    const exited = once(child, 'exit')
    process.kill(-child.pid, 'SIGKILL')
    assert.deepEqual(await exited, [null, 'SIGKILL'])
  }
  return { ...gateway, crash }
}

test('two control planes sharing egress state cannot run, even on different ports', {
  skip: process.platform !== 'linux',
}, async (t) => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'vm2api-owner-'))
  let host
  t.after(async () => {
    await host?.crash()
    fs.rmSync(project, { recursive: true })
  })
  host = await startOwner(project, { KIN_EGRESS_RUNTIME: 'process' })
  const startContainerRuntime = () =>
    startOwner(project, { KIN_EGRESS_RUNTIME: 'container', KIN_DATA_DIR: path.join(project, 'other-db') })
  const expectRejected = () =>
    assert.rejects(async () => {
      const contender = await startContainerRuntime()
      await contender.crash()
    }, /vm2api_control_plane_already_running/)
  await expectRejected()
  assert.equal((await fetch(`${host.baseUrl}/health`)).status, 200)
  assert.equal(fs.existsSync(path.join(project, 'other-db')), false, 'reject before opening a second store')

  const bootstrap = spawnSync('sh', ['scripts/docker-entrypoint.sh'], {
    env: { ...process.env, KIN_PROJECT_ROOT: project },
    encoding: 'utf8',
    timeout: 3000,
  })
  assert.equal(bootstrap.status, 75, bootstrap.stderr)
  assert.match(bootstrap.stderr, /vm2api_control_plane_already_running/)
  assert.equal(fs.existsSync(path.join(project, 'bin')), false, 'rejected bootstrap must not touch shared binaries')
  // A second rejected launch must also leave the same live schema intact.
  await expectRejected()
  assert.equal((await fetch(`${host.baseUrl}/health`)).status, 200)

  await host.crash()
  // Reacquiring the lock must work both with the original data directory
  // and a different one. The isolated test runner also checks for survivors.
  await fc.assert(
    fc.asyncProperty(fc.constantFrom('process', 'container'), fc.boolean(), async (runtime, reuseData) => {
      const replacement = await startOwner(project, {
        KIN_EGRESS_RUNTIME: runtime,
        KIN_DATA_DIR: path.join(project, reuseData ? 'data' : 'other-db'),
      })
      try {
        assert.equal(replacement.pgSchema, host.pgSchema)
        assert.equal((await fetch(`${replacement.baseUrl}/health`)).status, 200)
      } finally {
        await replacement.crash()
      }
    }),
    {
      seed: 19305,
      numRuns: 3,
      examples: [
        ['container', false],
        ['process', true],
      ],
    },
  )
})
