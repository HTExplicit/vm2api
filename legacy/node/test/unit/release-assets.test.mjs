import { test } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { seedEncryptedPackage } from '../../../../test/fixtures/crag-license.mjs'
import {
  imageAssets,
  stagedAssets,
  verifyCragArchive,
  writeProvenance,
  supplierBuildFor,
  verifyDraft,
  verifyReleaseAssets,
} from '../../../../scripts/release-assets.mjs'

const pinned = JSON.parse(fs.readFileSync(new URL('../../../../deploy/payload.json', import.meta.url), 'utf8'))
const manifestAsset = pinned.files.find((file) => file.path === 'share/crag/kernels/v2/amd64/manifest.json').asset
const encryptedAsset = pinned.files.find(
  (file) => file.path === 'share/crag/kernels/v2/amd64/crag-v2.payload.enc',
).asset
const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex')

const upstream196 = JSON.parse(
  fs.readFileSync(new URL('../../../../docs/releases/v1.4.196-binaries.json', import.meta.url), 'utf8'),
)
const previous = JSON.parse(
  fs.readFileSync(new URL('../../../../docs/releases/v1.4.194-binaries.json', import.meta.url), 'utf8'),
)

test('supplier proof checks every current pin using its own official release', () => {
  const calls = []
  const readRelease = (tag) => {
    calls.push(tag)
    return {
      tag_name: tag,
      draft: false,
      html_url: 'https://example.test/' + tag,
      assets: [...imageAssets(pinned).values()]
        .map(({ file }) => file)
        .filter((file) => file && (file.release || pinned.release) === tag)
        .map((file) => ({ name: file.asset, size: file.size, digest: 'sha256:' + file.sha256 })),
    }
  }
  const result = supplierBuildFor(pinned, readRelease)
  assert.deepEqual(calls.sort(), [pinned.crag_release, pinned.release].sort())
  assert.equal(result.assets.length, 22)
  assert.equal(result.assets.find((asset) => asset.name === manifestAsset).release, pinned.crag_release)
  assert.notEqual(result.assets.find((asset) => asset.name === 'kin-kernel-crag').release, pinned.release)
  assert.throws(() => supplierBuildFor(pinned, (tag) => {
    const release = readRelease(tag)
    release.assets[0].digest = 'sha256:' + '0'.repeat(64)
    return release
  }), /supplier digest mismatch/)
})

test('the 196 release carries the new OAuth helper and retains the other pinned assets', () => {
  assert.deepEqual(
    upstream196.assets.filter((file) => file.name !== 'kin-oauth-auth'),
    previous.assets.filter((file) => file.name !== 'kin-oauth-auth'),
  )
  assert.notEqual(upstream196.payload_source.oauth_helper.sha256, previous.payload_source.oauth_helper.sha256)
})

test('the complete release derives twenty-two pinned assets and image-built egress from the image', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vm2api-release-assets-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const files = pinned.files.map((file) => {
    const bytes = Buffer.from(
      file.asset === manifestAsset
        ? JSON.stringify({ payload: { plaintext_sha256: 'core-commitment' } })
        : `image bytes for ${file.asset}`,
    )
    fs.writeFileSync(path.join(dir, file.asset), bytes)
    return { ...file, size: bytes.length, sha256: sha256(bytes) }
  })
  fs.writeFileSync(path.join(dir, 'kin-egress'), 'fork-built egress')
  const manifest = { ...pinned, files }
  const mapping = imageAssets(manifest)
  assert.equal(mapping.size, 23)
  assert.deepEqual(mapping.get('kin-kernel').sources, ['image-bin/kin-kernel', 'image-wrap-cli/kin-kernel.bin'])
  assert.equal(mapping.get(manifestAsset).sources[0], 'image-crag/kernels/v2/amd64/manifest.json')
  assert.equal(mapping.get('libc.so.6').sources[0], 'image-wrap-cli/glibc239/libc.so.6')
  assert.deepEqual(mapping.get('crag-v2-licensed-amd64.tar.gz').sources, ['image-crag/crag-v2-licensed-amd64.tar.gz'])
  assert.equal(mapping.has('cc-node'), false)
  const expected = stagedAssets(manifest, dir)
  assert.equal(expected.length, 23)
  const digestOf = (name) => expected.find((asset) => asset.name === name).digest.slice('sha256:'.length)
  const upstreamBuild = {
    application_release: 'v1.4.196',
    assets: expected.map((asset) => ({ name: asset.name, size: asset.size, sha256: digestOf(asset.name) })),
  }
  const cragBuild = {
    application_release: 'v1.4.196',
    core_plaintext_sha256: 'core-commitment',
    assets: Object.fromEntries(
      expected.filter((asset) => asset.name.startsWith('crag-v2-')).map((asset) => [asset.name, digestOf(asset.name)]),
    ),
  }
  const image = `ghcr.io/htexplicit/vm2api@sha256:${'1'.repeat(64)}`
  expected.push(
    writeProvenance({
      manifest,
      dir,
      image,
      sourceCommit: 'fork-source',
      upstreamBuild,
      cragBuild,
      assets: [...expected],
    }),
  )
  assert.equal(expected.length, 24)
  const provenance = JSON.parse(fs.readFileSync(path.join(dir, 'build-provenance.json')))
  assert.equal(provenance.image, image)
  assert.equal(provenance.source_commit, 'fork-source')
  assert.equal(provenance.assets.length, 23)
  assert.equal(provenance.upstream.build.application_release, 'v1.4.196')
  assert.equal(
    provenance.upstream.build.assets.some((asset) => asset.name === 'kin-egress'),
    false,
  )
  assert.equal(provenance.upstream.build.assets.length, 22)
  assert.deepEqual(provenance.upstream.crag, cragBuild)
  for (const name of ['kin-worker', 'cli-node']) {
    const recorded = upstreamBuild.assets.find((asset) => asset.name === name)
    recorded.sha256 = '0'.repeat(64)
    assert.throws(
      () =>
        writeProvenance({
          manifest,
          dir,
          image,
          sourceCommit: 'fork-source',
          upstreamBuild,
          cragBuild,
          assets: expected.slice(0, -1),
        }),
      new RegExp(`${name}: upstream provenance mismatch`),
    )
    recorded.sha256 = digestOf(name)
  }
  assert.equal(provenance.source_built['kin-egress'].source_commit, 'fork-source')
  const release = { draft: true, tag_name: 'v1.4.6901', assets: expected.map((entry) => ({ ...entry })) }
  verifyReleaseAssets(release, 'v1.4.6901', expected)
  release.assets.find((entry) => entry.name === 'kin-egress').digest = `sha256:${'0'.repeat(64)}`
  assert.throws(() => verifyReleaseAssets(release, 'v1.4.6901', expected), /kin-egress: release checksum mismatch/)
  fs.writeFileSync(path.join(dir, 'cli-node'), 'wrong cli-node')
  assert.throws(() => stagedAssets(manifest, dir), /cli-node: pinned size mismatch/)
})

test('release CRAG archive verifies its signature and exactly matches the image factory', {
  skip: process.platform === 'win32' ? 'signed ELF verification requires Unix executable permissions' : false,
}, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vm2api-release-crag-test-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const source = path.join(dir, 'crag-v2-licensed-amd64')
  const claudeDir = path.basename(path.dirname(pinned.files.find((file) => file.path.endsWith('/claude')).path))
  const claudeVersion = claudeDir.replace(/^claude-code-/, '')
  fs.renameSync(seedEncryptedPackage(path.join(dir, 'source'), { claudeVersion }), source)
  const signed = JSON.parse(fs.readFileSync(path.join(source, 'manifest.json'), 'utf8'))
  for (const name of ['LICENSES.txt', claudeDir + '/LICENSE.md', 'kernel.json.example', 'unpack-note.md']) {
    fs.writeFileSync(path.join(source, name), name)
    signed.sha256[name] = sha256(Buffer.from(name))
  }
  fs.writeFileSync(path.join(source, 'manifest.json'), JSON.stringify(signed))
  const archive = pinned.files.find((file) => file.asset === 'crag-v2-licensed-amd64.tar.gz')
  execFileSync('tar', ['-czf', path.join(dir, archive.asset), '-C', dir, 'crag-v2-licensed-amd64'])
  for (const file of pinned.files.filter((item) => item.path.startsWith('share/crag/kernels/v2/amd64/'))) {
    fs.copyFileSync(
      path.join(source, file.path.slice('share/crag/kernels/v2/amd64/'.length)),
      path.join(dir, file.asset),
    )
  }
  assert.equal(verifyCragArchive(pinned, dir).payload.plaintext_sha256, signed.payload.plaintext_sha256)
  fs.writeFileSync(path.join(dir, encryptedAsset), 'different factory bytes')
  assert.throws(() => verifyCragArchive(pinned, dir), /CRAG archive and image factory differ/)
})

test('release uploads reject a public release and a different draft tag', () => {
  assert.throws(() => verifyDraft({ draft: false, tag_name: 'v1.4.6901' }, 'v1.4.6901'), /public release/)
  assert.throws(() => verifyDraft({ draft: true, tag_name: 'v1.4.6902' }, 'v1.4.6901'), /tag mismatch/)
})
