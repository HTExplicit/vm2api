import assert from 'node:assert/strict'
import fc from 'fast-check'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { verifyCragArchive } from '../../../../scripts/release-assets.mjs'
import { seedEncryptedPackage } from '../../../../test/fixtures/crag-package.mjs'

const root = path.resolve(import.meta.dirname, '../../../..')
const pins = JSON.parse(fs.readFileSync(path.join(root, 'deploy/payload.json'), 'utf8'))
const prefix = 'share/crag/kernels/v2/amd64/'
const members = pins.files.filter((file) => file.path.startsWith(prefix))
const archive = pins.files.find((file) => file.asset === 'crag-v2-licensed-amd64.tar.gz').asset
const claudePath = members.find((file) => file.path.endsWith('/claude')).path.slice(prefix.length)
const claudeDir = path.posix.dirname(claudePath)

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vm2api-release-test-'))
  t.after(() => fs.rmSync(dir, { recursive: true }))
  return dir
}

// de983a2e9. The runner checks out the source and has Node before it has any npm packages.
test('release CLI reaches argument validation in a checkout without node_modules', (t) => {
  const checkout = tempDir(t)
  fs.cpSync(path.join(root, 'legacy/node/src'), path.join(checkout, 'legacy/node/src'), { recursive: true })
  fs.mkdirSync(path.join(checkout, 'scripts'))
  const entry = 'scripts/release-assets.mjs'
  fs.copyFileSync(path.join(root, entry), path.join(checkout, entry))
  fc.assert(
    fc.property(fc.integer({ min: 0, max: 68 }), fc.boolean(), (length, malformed) => {
      // Omit the tag on purpose. Even a valid digest stops at argument validation.
      const hex = (malformed ? 'z' : 'a').repeat(length)
      const args = length ? ['--image', 'example.invalid/fixture@sha256:' + hex] : []
      const result = spawnSync(process.execPath, ['--no-global-search-paths', entry, ...args], {
        cwd: checkout,
        env: { ...process.env, NODE_OPTIONS: '', NODE_PATH: '', PATH: '' },
        encoding: 'utf8',
      })
      assert.ifError(result.error)
      assert.equal(result.status, 1, result.stderr)
      assert.match(
        result.stderr,
        length === 64 && !malformed ? /--tag is required/ : /an exact image digest is required/,
      )
      assert.equal(fs.existsSync(path.join(checkout, 'dist')), false)
    }),
    {
      seed: 1251546,
      numRuns: 12,
      examples: [
        [0, false],
        [63, false],
        [64, false],
        [64, true],
        [65, false],
      ],
    },
  )
})

for (const layout of ['wrapped', 'flat']) {
  test(`release checks the signature and every factory member in a ${layout} CRAG archive`, {
    skip: process.platform === 'win32' && 'signed ELF verification requires Unix executable permissions',
  }, (t) => {
    const dir = tempDir(t)
    const wrapper = 'crag-v2-licensed-amd64'
    const source = path.join(dir, wrapper)
    const seeded = seedEncryptedPackage(path.join(dir, 'source'), {
      revision: layout,
      arch: 'amd64',
      claudeVersion: claudeDir.slice('claude-code-'.length),
    })
    fs.renameSync(seeded, source)
    const manifestFile = path.join(source, 'manifest.json')
    const signed = JSON.parse(fs.readFileSync(manifestFile, 'utf8'))
    for (const name of [
      'LICENSES.txt',
      `${claudeDir}/LICENSE.md`,
      'kernel.json.example',
      'unpack-note.md',
      'archive-only.txt',
    ]) {
      fs.writeFileSync(path.join(source, name), name)
      signed.sha256[name] = createHash('sha256').update(name).digest('hex')
    }
    fs.writeFileSync(manifestFile, JSON.stringify(signed))
    for (const { path: member, asset } of members) {
      fs.copyFileSync(path.join(source, member.slice(prefix.length)), path.join(dir, asset))
    }
    const pack = () =>
      execFileSync('tar', [
        '-czf',
        path.join(dir, archive),
        '-C',
        layout === 'wrapped' ? dir : source,
        layout === 'wrapped' ? wrapper : '.',
      ])
    pack()
    assert.deepEqual(verifyCragArchive(pins, dir), signed)

    // Both fixture executables have the same bytes. Counting rows or comparing bytes alone
    // cannot tell that the pin list named one archive path twice and left the other out.
    for (const name of ['crag-v2', './crag-v2']) {
      const files = pins.files.map((file) =>
        file.path === prefix + claudePath ? { ...file, path: prefix + name } : file,
      )
      assert.throws(() => verifyCragArchive({ ...pins, files }, dir), /unknown or repeated CRAG factory member/)
    }

    // A one-byte difference in any compared file must be detected even when its length is unchanged.
    for (const { asset } of members) {
      const file = path.join(dir, asset)
      const original = fs.readFileSync(file)
      const changed = Buffer.from(original)
      changed[changed.length - 1] ^= 1
      fs.writeFileSync(file, changed)
      assert.throws(() => verifyCragArchive(pins, dir), {
        message: `${asset}: CRAG archive and image factory differ`,
      })
      fs.writeFileSync(file, original)
    }

    // The staged manifest always agrees with the archive, including in the rejection cases.
    const stagedManifest = members.find((file) => file.path === prefix + 'manifest.json').asset
    const signature = Buffer.from(signed.payload.signature, 'base64url')
    signature[0] ^= 1
    const invalid = [
      { signature: signature.toString('base64url') },
      { signature: signed.payload.signature + '=' },
      { signature: '' },
      {
        plaintext_sha256:
          (signed.payload.plaintext_sha256[0] === '0' ? '1' : '0') + signed.payload.plaintext_sha256.slice(1),
      },
    ]
    for (const change of invalid) {
      fs.writeFileSync(manifestFile, JSON.stringify({ ...signed, payload: { ...signed.payload, ...change } }))
      fs.copyFileSync(manifestFile, path.join(dir, stagedManifest))
      pack()
      assert.throws(() => verifyCragArchive(pins, dir), /signature verification failed: crag_v2_manifest_invalid/)
    }
  })
}
