#!/usr/bin/env node
/** Extract the complete pinned payload and source-built egress from one final image. */
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { parseArgs } from 'node:util'
import { fileURLToPath } from 'node:url'
import { createFileReadBuffer, equalFileContents, readFileDigest } from '../legacy/node/src/lib/core/file-content.mjs'
import { createRequire } from 'node:module'

const root = path.resolve(import.meta.dirname, '..')
export function imageAssets(manifest) {
  const assets = new Map()
  for (const file of manifest.files) {
    const source = file.path
      .replace(/^bin\//, 'image-bin/')
      .replace(/^share\/wrap-cli\//, 'image-wrap-cli/')
      .replace(/^share\/crag\//, 'image-crag/')
    assert.notEqual(source, file.path, `${file.path}: unknown image payload location`)
    const existing = assets.get(file.asset)
    if (existing) {
      assert.equal(existing.file.size, file.size, `${file.asset}: conflicting pinned sizes`)
      assert.equal(existing.file.sha256, file.sha256, `${file.asset}: conflicting pinned checksums`)
      existing.sources.push(source)
    } else assets.set(file.asset, { file, sources: [source] })
  }
  assert.equal(assets.size, 22, 'the release contains twenty-two pinned upstream assets')
  assets.set('kin-egress', { sources: ['image-bin/kin-egress'] })
  return assets
}

function assetDigest(name, bytes) {
  return { name, size: bytes.length, digest: `sha256:${crypto.createHash('sha256').update(bytes).digest('hex')}` }
}

export function stagedAssets(manifest, dir) {
  const scratch = createFileReadBuffer()
  return [...imageAssets(manifest)].map(([name, { file }]) => {
    const { size, digest } = readFileDigest(path.join(dir, name), { scratch })
    const result = { name, size, digest: `sha256:${digest}` }
    if (file) {
      assert.equal(result.size, file.size, `${name}: pinned size mismatch`)
      assert.equal(result.digest, `sha256:${file.sha256}`, `${name}: pinned checksum mismatch`)
    }
    return result
  })
}

export function verifyCragArchive(manifest, dir) {
  // Load runtime dependencies only for archive verification, after validating CLI options.
  const { verifyCragV2Tree } = createRequire(import.meta.url)('../legacy/node/src/lib/vm/crag-package.mjs')
  const archive = manifest.files.find((file) => file.asset === 'crag-v2-licensed-amd64.tar.gz')
  const members = manifest.files.filter((file) => file.path.startsWith('share/crag/kernels/v2/amd64/'))
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'vm2api-release-crag-'))
  try {
    execFileSync('tar', ['-xzf', path.join(dir, archive.asset), '-C', staging])
    const wrapper = path.join(staging, 'crag-v2-licensed-amd64')
    const packageRoot = fs.existsSync(wrapper) ? wrapper : staging
    const checked = verifyCragV2Tree(packageRoot, { arch: 'amd64' })
    assert.equal(checked.ok, true, `CRAG archive signature verification failed: ${checked.code}`)
    assert.equal(members.length, 9, 'the CRAG factory contains nine pinned members')
    const remaining = new Set(['manifest.json', ...Object.keys(checked.manifest.sha256)])
    for (const file of members) {
      const relative = file.path.slice('share/crag/kernels/v2/amd64/'.length)
      assert.ok(remaining.delete(relative), `unknown or repeated CRAG factory member: ${relative}`)
      assert.ok(
        equalFileContents(path.join(packageRoot, relative), path.join(dir, file.asset)),
        `${file.asset}: CRAG archive and image factory differ`,
      )
    }
    return checked.manifest
  } finally {
    fs.rmSync(staging, { recursive: true, force: true })
  }
}

export function supplierBuildFor(manifest, readRelease) {
  const releases = new Map()
  const assets = []
  for (const [name, { file }] of imageAssets(manifest)) {
    if (!file) continue
    const tag = file.release || manifest.release
    if (!releases.has(tag)) {
      const release = readRelease(tag)
      assert.equal(release.tag_name, tag)
      assert.equal(release.draft, false, tag + ': supplier release is private')
      releases.set(tag, release)
    }
    const official = releases.get(tag).assets.find((asset) => asset.name === name)
    assert.ok(official, name + ': missing supplier asset in ' + tag)
    assert.equal(official.size, file.size, name + ': supplier size mismatch')
    assert.equal(official.digest, 'sha256:' + file.sha256, name + ': supplier digest mismatch')
    assets.push({ name, size: official.size, sha256: file.sha256, release: tag, url: official.browser_download_url })
  }
  return {
    releases: [...releases.values()].map((release) => ({ tag: release.tag_name, url: release.html_url })),
    assets,
  }
}

export function writeProvenance({ manifest, dir, image, sourceCommit, upstreamBuild, cragBuild, assets }) {
  const pinnedAssets = assets.filter((asset) => asset.name !== 'kin-egress')
  for (const asset of pinnedAssets) {
    const upstream = upstreamBuild.assets.find((item) => item.name === asset.name)
    assert.equal(asset.size, upstream.size, `${asset.name}: upstream provenance size mismatch`)
    assert.equal(asset.digest, `sha256:${upstream.sha256}`, `${asset.name}: upstream provenance mismatch`)
  }
  for (const asset of assets.filter((item) => item.name.startsWith('crag-v2-'))) {
    assert.equal(asset.digest, `sha256:${cragBuild.assets[asset.name]}`, `${asset.name}: CRAG provenance mismatch`)
  }
  const manifestAsset = manifest.files.find((file) => file.path === 'share/crag/kernels/v2/amd64/manifest.json').asset
  const signedManifest = JSON.parse(fs.readFileSync(path.join(dir, manifestAsset), 'utf8'))
  assert.equal(
    signedManifest.payload.plaintext_sha256,
    cragBuild.core_plaintext_sha256,
    'CRAG core commitment mismatch',
  )
  const provenance = {
    source_commit: sourceCommit,
    image,
    upstream: {
      repository: manifest.repo,
      release: manifest.release,
      build: {
        ...upstreamBuild,
        assets: upstreamBuild.assets.filter((asset) => pinnedAssets.some((item) => item.name === asset.name)),
      },
      crag: cragBuild,
    },
    source_built: {
      'kin-egress': {
        repository: 'HTExplicit/vm2api',
        source_commit: sourceCommit,
        path: 'worker/cmd/kin-egress',
        toolchain_image: 'golang:1.26-bookworm',
        build_flags: ['-buildvcs=false', '-trimpath', '-ldflags=-s -w'],
      },
    },
    assets,
  }
  const bytes = Buffer.from(`${JSON.stringify(provenance, null, 2)}\n`)
  fs.writeFileSync(path.join(dir, 'build-provenance.json'), bytes)
  return assetDigest('build-provenance.json', bytes)
}

export function verifyDraft(release, tag) {
  assert.equal(release.draft, true, 'refusing to replace assets of a public release')
  assert.equal(release.tag_name, tag, 'release tag mismatch')
}

export function verifyReleaseAssets(release, tag, expected) {
  verifyDraft(release, tag)
  assert.deepEqual(release.assets.map((asset) => asset.name).sort(), expected.map((asset) => asset.name).sort())
  for (const file of expected) {
    const asset = release.assets.find((item) => item.name === file.name)
    assert.equal(asset.size, file.size, `${file.name}: release size mismatch`)
    assert.equal(asset.digest, file.digest, `${file.name}: release checksum mismatch`)
  }
}

function main() {
  const { values: opts } = parseArgs({
    options: { image: { type: 'string' }, tag: { type: 'string' }, dest: { type: 'string', default: 'dist' } },
  })
  assert.match(opts.image || '', /@sha256:[a-f0-9]{64}$/, 'an exact image digest is required')
  assert.ok(opts.tag, '--tag is required')
  const capture = (command, args) => execFileSync(command, args, { encoding: 'utf8' }).trim()
  const run = (command, args) => execFileSync(command, args, { stdio: 'inherit' })
  const releaseApi = capture('gh', ['release', 'view', opts.tag, '--json', 'apiUrl', '--jq', '.apiUrl'])
  const readRelease = () => JSON.parse(capture('gh', ['api', releaseApi]))
  verifyDraft(readRelease(), opts.tag)

  fs.mkdirSync(opts.dest, { recursive: true })
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'deploy/payload.json'), 'utf8'))
  run('docker', ['pull', opts.image])
  const container = capture('docker', ['create', opts.image])
  try {
    for (const [name, { sources }] of imageAssets(manifest)) {
      const target = path.join(opts.dest, name)
      for (const [index, source] of sources.entries()) {
        const copied = index === 0 ? target : `${target}.duplicate`
        run('docker', ['cp', `${container}:/opt/vm2api/${source}`, copied])
        if (index > 0) {
          assert.ok(equalFileContents(copied, target), `${name}: image copies differ`)
          fs.rmSync(copied)
        }
      }
    }
  } finally {
    run('docker', ['rm', container])
  }
  const expected = stagedAssets(manifest, opts.dest)
  const signedCrag = verifyCragArchive(manifest, opts.dest)
  const upstreamBuild = supplierBuildFor(manifest, (tag) =>
    JSON.parse(capture('gh', ['api', `repos/${manifest.repo}/releases/tags/${tag}`])),
  )
  const cragBuild = {
    release: manifest.crag_release,
    source_repository: 'dofastted/crag',
    software_version: signedCrag.software_version,
    core_plaintext_sha256: signedCrag.payload.plaintext_sha256,
    assets: Object.fromEntries(upstreamBuild.assets
      .filter((asset) => asset.release === manifest.crag_release)
      .map((asset) => [asset.name, asset.sha256])),
  }
  expected.push(
    writeProvenance({
      manifest,
      dir: opts.dest,
      image: opts.image,
      sourceCommit: capture('git', ['rev-parse', 'HEAD']),
      upstreamBuild,
      cragBuild,
      assets: [...expected],
    }),
  )
  verifyDraft(readRelease(), opts.tag)
  run('gh', ['release', 'upload', opts.tag, '--clobber', ...expected.map((file) => path.join(opts.dest, file.name))])
  verifyReleaseAssets(readRelease(), opts.tag, expected)
  console.log(`All 24 draft assets verified for ${opts.image}; twenty-two upstream pins and image-built egress match`)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()
