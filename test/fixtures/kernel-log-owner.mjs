import { spawn } from 'node:child_process'
import { setImmediate } from 'node:timers/promises'

const [role, input] = process.argv.slice(2)
if (role === 'writer') {
  const { stdout, stderr, width, exitCode } = JSON.parse(input)
  const buffers = [Buffer.from(stdout), Buffer.from(stderr)]
  const length = Math.max(buffers[0].length, buffers[1].length)
  for (let offset = 0; offset < length; offset += width) {
    for (const [index, stream] of [process.stdout, process.stderr].entries()) {
      const chunk = buffers[index].subarray(offset, offset + width)
      if (chunk.length) await new Promise((resolve) => stream.write(chunk, resolve))
    }
    await setImmediate()
  }
  process.exitCode = exitCode
} else {
  const { captureCodexKernelLogs } = await import('../../legacy/node/src/lib/transport/codex-kernel-supervisor.mjs')
  const writer = spawn(process.execPath, [import.meta.filename, 'writer', input], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  captureCodexKernelLogs(writer, (record) => process.stdout.write(JSON.stringify(record) + '\n'))
  // In pipes-only mode the writer's process handle cannot keep this owner
  // alive. Waiting here would mask loss of the final output.
  if (role === 'pipes-only') writer.unref()
}
