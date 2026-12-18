import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import fc from 'fast-check'
import * as releaseTools from '../../../../scripts/release-assets.mjs'
import * as runtime from '../../src/lib/vm/wrap-cli-runtime.mjs'

function temporaryRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-history-'))
  t.after(() => fs.rmSync(root, { recursive: true }))
  return root
}

// Fork 4d0b21aa7, 7766b7436, c5b8c866a and 827e09b73 each replaced a stale source record.
test('release provenance ties the selected image assets to the current supplier evidence', (t) => {
  const root = temporaryRoot(t)
  const pins = JSON.parse(fs.readFileSync(new URL('../../../../deploy/payload.json', import.meta.url), 'utf8'))
  const version = fs
    .readFileSync(new URL('../../../../VERSION', import.meta.url), 'utf8')
    .trim()
    .split('.')
  const application = 'v' + [version[0], version[1], Math.floor(Number(version[2]) / 100)].join('.')
  const commitment = createHash('sha256').update('synthetic published core').digest('hex')
  const manifestAsset = pins.files.find((file) => file.path === 'share/crag/kernels/v2/amd64/manifest.json').asset
  fs.writeFileSync(path.join(root, manifestAsset), JSON.stringify({ payload: { plaintext_sha256: commitment } }))
  const unique = [...new Map(pins.files.map((file) => [file.asset, file])).values()]
  const records = unique.map((file) => ({
    name: file.asset,
    size: file.size,
    sha256: file.sha256,
    release: file.release || pins.release,
  }))
  const upstreamBuild =
    typeof releaseTools.supplierBuildFor === 'function'
      ? releaseTools.supplierBuildFor(pins, (tag) => ({
          tag_name: tag,
          draft: false,
          html_url: 'https://example.test/' + tag,
          assets: records
            .filter((row) => row.release === tag)
            .map((row) => ({
              name: row.name,
              size: row.size,
              digest: 'sha256:' + row.sha256,
              browser_download_url: 'https://example.test/' + tag + '/' + row.name,
            })),
        }))
      : { application_release: application, assets: records }
  const cragBuild = {
    core_plaintext_sha256: commitment,
    assets: Object.fromEntries(records.map((row) => [row.name, row.sha256])),
  }
  fc.assert(
    fc.property(fc.shuffledSubarray(records, { minLength: 1 }), fc.boolean(), (selected, includeEgress) => {
      const assets = selected.map((row) => ({ name: row.name, size: row.size, digest: 'sha256:' + row.sha256 }))
      if (includeEgress) assets.push({ name: 'kin-egress', size: 3, digest: 'sha256:' + '3'.repeat(64) })
      releaseTools.writeProvenance({
        manifest: pins,
        dir: root,
        image: 'fixture',
        sourceCommit: 'local',
        upstreamBuild,
        cragBuild,
        assets,
      })
      const report = JSON.parse(fs.readFileSync(path.join(root, 'build-provenance.json'), 'utf8'))
      assert.deepEqual(report.assets, assets)
      const build = report.upstream.build
      const wanted = new Set(selected.map((row) => row.name))
      assert.deepEqual(
        build.assets,
        upstreamBuild.assets.filter((row) => wanted.has(row.name)),
      )
      if (Object.hasOwn(build, 'source_record')) {
        assert.equal(build.source_record, 'docs/releases/' + application + '-binaries.json')
        const source = JSON.parse(fs.readFileSync(new URL('../../' + build.source_record, import.meta.url), 'utf8'))
        assert.equal(source.application_release, application)
      } else {
        const tags = [...new Set(records.map((row) => row.release))]
        assert.deepEqual(build.releases.map((row) => row.tag).sort(), tags.sort())
        for (const row of build.assets) {
          assert.ok(
            build.releases.some(
              (release) => release.tag === row.release && release.url === 'https://example.test/' + row.release,
            ),
          )
        }
      }
    }),
    {
      seed: 35111,
      numRuns: 32,
      includeErrorInReport: true,
      examples: [
        [[records[0]], false],
        [records, true],
      ],
    },
  )
})

const architecture = fc.constantFrom(
  ['x64', 'amd64'],
  ['x86_64', 'amd64'],
  [' AMD64 ', 'amd64'],
  ['aarch64', 'arm64'],
  ['ARM64', 'arm64'],
)

test('upstream 46479e728 package selection honors the Linux image platform and normalizes CPU aliases', () => {
  fc.assert(
    fc.property(architecture, architecture, fc.boolean(), ([host, fallback], [image, expected], explicit) => {
      const dockerDefaultPlatform = explicit ? 'linux/' + image.trim() : ''
      assert.equal(
        runtime.cragV2Arch({ arch: host, platform: 'linux', dockerDefaultPlatform }),
        explicit ? expected : fallback,
      )
    }),
    { seed: 35112, numRuns: 36, includeErrorInReport: true, examples: [[['x64', 'amd64'], ['arm64', 'arm64'], true]] },
  )
})

test('upstream 4abcbb943 unstaged slots respect their explicit architecture, Docker platform and cached target', (t) => {
  const root = temporaryRoot(t)
  const cached = path.join(root, 'share/crag/kernels/v2/amd64')
  fs.mkdirSync(cached, { recursive: true })
  fs.writeFileSync(path.join(cached, 'manifest.json'), '{}')
  fc.assert(
    fc.property(architecture, architecture, fc.boolean(), ([vmArch, direct], [image, selected], setVm) => {
      const slot = { id: 'fixture', node_id: 'node-local', ...(setVm && { arch: vmArch }) }
      assert.equal(
        runtime.cragSlotArch(root, slot, {
          platform: 'linux',
          arch: 'x64',
          dockerDefaultPlatform: 'linux/' + image.trim(),
        }),
        setVm ? direct : selected,
      )
      assert.equal(
        runtime.cragSlotArch(
          root,
          { id: 'unstaged' },
          {
            platform: 'linux',
            arch: 'arm64',
            dockerDefaultPlatform: '',
          },
        ),
        'amd64',
      )
    }),
    { seed: 35113, numRuns: 28, includeErrorInReport: true, examples: [[['x64', 'amd64'], ['arm64', 'arm64'], false]] },
  )
})
