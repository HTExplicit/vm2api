import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { readFileDigest } from '../core/file-content.mjs'
import { elf64ExecutableMachine } from './elf-header.mjs'
import { decodeLicenseBytes } from './crag-license-format.mjs'
import { isCustomOsRuntimeMode, resolveHostSharedStoreDir, validateReadOnlyNoFollowPath } from './custom-os-runtime.mjs'
import { CRAG_CLAUDE_DIR_RE, resolveManifestClaudePath } from './slot-engine.mjs'

export const CRAG_V2_ENTRY = 'crag-v2'
const CRAG_V2_CAPS = Object.freeze(['official_full', 'zero', 'cancel', 'telemetry', 'unix_socket_envelope'])

function isSha256Hex(value) {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
}

export function normalizeCragArch(raw) {
  const value = String(raw || '')
    .trim()
    .toLowerCase()
  if (value === 'x64' || value === 'x86_64' || value === 'amd64') return 'amd64'
  if (value === 'arm64' || value === 'aarch64') return 'arm64'
  return value
}

export function dockerPlatformArch(
  platformSpec = process.env.DOCKER_DEFAULT_PLATFORM,
  hostPlatform = process.platform,
) {
  const raw = String(platformSpec || '')
    .trim()
    .toLowerCase()
  if (!raw) return ''
  const parts = raw.split('/').filter(Boolean)
  if (parts.length === 1) return hostPlatform === 'linux' ? normalizeCragArch(parts[0]) : raw
  if (parts[0] !== 'linux') return raw
  return normalizeCragArch(parts[1])
}

export function cragV2Arch({
  arch = process.arch,
  platform = process.platform,
  dockerDefaultPlatform = process.env.DOCKER_DEFAULT_PLATFORM,
} = {}) {
  if (platform === 'linux') return normalizeCragArch(arch)
  const slotArch = dockerPlatformArch(dockerDefaultPlatform, platform)
  if (slotArch) return slotArch
  return normalizeCragArch(arch)
}

function packageError(code, reason) {
  return { ok: false, code, error: 'CRAG v2 ' + reason }
}

function invalidManifest(reason) {
  return packageError('crag_v2_manifest_invalid', reason)
}

export function listCragV2Files(dir, prefix = '') {
  const rows = []
  let names = []
  try {
    names = fs.readdirSync(dir)
  } catch {
    return packageError('crag_v2_package_missing', 'package directory is missing')
  }
  for (const name of names) {
    const rel = prefix ? `${prefix}/${name}` : name
    if (rel.split('/').some((part) => part === '..' || part === '')) {
      return invalidManifest(`path is unsafe: ${rel}`)
    }
    const abs = path.join(dir, name)
    let st
    try {
      st = fs.lstatSync(abs)
    } catch {
      return packageError('crag_v2_package_missing', `package missing ${rel}`)
    }
    if (st.isSymbolicLink()) {
      return packageError('crag_v2_symlink', `package symlink is not allowed: ${rel}`)
    }
    if (st.isDirectory()) {
      const nested = listCragV2Files(abs, rel)
      if (nested.ok === false) return nested
      rows.push(...nested)
    } else if (st.isFile()) rows.push(rel)
    else return invalidManifest(`package member is not a regular file: ${rel}`)
  }
  return rows
}

/**
 * Member digests keyed by inode identity, size, mtime and ctime. Rehashing the ~100 MB package on every
 * check blocked the event loop for seconds at a time (slot-image warm runs it per kernel per node, license
 * checks per slot). Any write changes ctime, so a modified member is always rehashed.
 *
 * The map is also persisted under KIN_DATA_DIR: every blue/green controller starts empty and otherwise
 * rehashes every slot's copy of the package (~70 slots x ~430 MB official Claude binary) synchronously in its
 * first minutes, which kept the control plane's event loop saturated after each deploy. The same stat key is
 * required on load, so a replaced or rewritten member (new inode or ctime) is still hashed again.
 */
const memberDigestCache = new Map()
const MEMBER_HEAD_BYTES = 64
const MEMBER_DIGEST_CACHE_VERSION = 1
const MEMBER_DIGEST_PERSIST_DELAY_MS = 2_000
let memberDigestCacheLoaded = false
let memberDigestPersistTimer = null

export function memberDigestCacheFile(env = process.env) {
  const explicit = String(env.KIN_CRAG_DIGEST_CACHE_FILE || '').trim()
  if (explicit) return explicit === 'off' ? '' : explicit
  const dataDir = String(env.KIN_DATA_DIR || '').trim()
  return dataDir ? path.join(dataDir, 'cache', 'crag-member-digests.json') : ''
}

function loadPersistedMemberDigests() {
  if (memberDigestCacheLoaded) return
  memberDigestCacheLoaded = true
  const file = memberDigestCacheFile()
  if (!file) return
  let raw
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return
  }
  if (raw?.v !== MEMBER_DIGEST_CACHE_VERSION || !raw.entries || typeof raw.entries !== 'object') return
  for (const [member, e] of Object.entries(raw.entries)) {
    if (memberDigestCache.has(member)) continue
    if (
      !e ||
      typeof e.key !== 'string' ||
      !/^[a-f0-9]{64}$/.test(e.digest) ||
      !Number.isSafeInteger(e.size) ||
      typeof e.head !== 'string'
    ) {
      continue
    }
    const head = Buffer.from(e.head, 'base64')
    if (head.length !== Math.min(e.size, MEMBER_HEAD_BYTES)) continue
    memberDigestCache.set(member, { key: e.key, size: e.size, head, digest: e.digest })
  }
}

function persistMemberDigests() {
  const file = memberDigestCacheFile()
  if (!file) return
  const entries = {}
  for (const [member, e] of memberDigestCache) {
    // Slots come and go; drop members whose file is gone so the cache does not grow forever.
    if (!fs.existsSync(member)) {
      memberDigestCache.delete(member)
      continue
    }
    entries[member] = { key: e.key, size: e.size, head: e.head.toString('base64'), digest: e.digest }
  }
  const tmp = `${file}.${process.pid}.tmp`
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    fs.writeFileSync(tmp, JSON.stringify({ v: MEMBER_DIGEST_CACHE_VERSION, entries }), { mode: 0o600 })
    fs.renameSync(tmp, file)
  } catch {
    try {
      fs.rmSync(tmp, { force: true })
    } catch {}
  }
}

function schedulePersistMemberDigests() {
  if (memberDigestPersistTimer || !memberDigestCacheFile()) return
  memberDigestPersistTimer = setTimeout(() => {
    memberDigestPersistTimer = null
    persistMemberDigests()
  }, MEMBER_DIGEST_PERSIST_DELAY_MS)
  memberDigestPersistTimer.unref?.()
}

/** Test hook: forget the in-memory map and the persisted-load flag. */
export function resetMemberDigestCacheForTest() {
  memberDigestCache.clear()
  memberDigestCacheLoaded = false
  if (memberDigestPersistTimer) clearTimeout(memberDigestPersistTimer)
  memberDigestPersistTimer = null
}

export function flushMemberDigestCacheForTest() {
  if (memberDigestPersistTimer) clearTimeout(memberDigestPersistTimer)
  memberDigestPersistTimer = null
  persistMemberDigests()
}

export function memberDigest(file) {
  loadPersistedMemberDigests()
  const st = fs.lstatSync(file)
  const key = `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`
  const hit = memberDigestCache.get(file)
  if (hit?.key === key) return hit
  const entry = { key, ...readFileDigest(file, { headBytes: MEMBER_HEAD_BYTES }) }
  memberDigestCache.set(file, entry)
  schedulePersistMemberDigests()
  return entry
}

export function cragV2MemberMatches(file, digest) {
  return memberDigest(file).digest === digest
}

export function safeCragMemberPath(rel) {
  return (
    !rel.includes('\\') &&
    !rel.includes('\0') &&
    !rel.includes(':') &&
    rel.split('/').every((part) => part && part !== '.' && part !== '..')
  )
}

export function verifyCragV2Tree(
  dir,
  {
    arch = cragV2Arch(),
    expectedArch = null,
    expectedIssuerPublicKeyId = null,
    expectedPayloadKeyId = null,
    allowPreviousClaude = false,
    allowUnbundledStore = isCustomOsRuntimeMode(),
    sharedClaudeStoreRoot = '',
    externalClaudeBin = '',
    requireReadOnlyExternal = process.platform !== 'win32',
  } = {},
) {
  const targetArch = expectedArch ?? arch
  try {
    const root = fs.lstatSync(dir)
    if (root.isSymbolicLink()) return packageError('crag_v2_symlink', 'package root must not be a symlink')
    if (!root.isDirectory()) return packageError('crag_v2_package_missing', 'package root must be a directory')
  } catch {
    return packageError('crag_v2_package_missing', 'package directory is missing')
  }
  const listed = listCragV2Files(dir)
  if (listed.ok === false) return listed
  let manifest
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'))
  } catch {
    return invalidManifest('manifest.json is missing or invalid')
  }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return invalidManifest('manifest must be an object')
  }
  if (manifest.family !== 'crag' || manifest.version !== 'v2') {
    return invalidManifest('manifest family/version mismatch')
  }
  if (!['amd64', 'arm64'].includes(manifest.arch) || manifest.arch !== targetArch) {
    return packageError('crag_v2_arch_mismatch', `arch ${manifest.arch} does not match ${targetArch}`)
  }
  const v6 = manifest.kernel_generation === 6 || /^6\./.test(manifest.software_version)
  if (targetArch === 'arm64' && v6 &&
      (manifest.target !== 'aarch64-unknown-linux-gnu' || manifest.elf?.machine !== 183 || manifest.officialClaude?.elf?.machine !== 183)) {
    return packageError('crag_v2_arch_mismatch', 'CRAG 6 requires Linux ARM64 binaries')
  }
  if (manifest.encrypted !== true || manifest.runtime !== 'native' || manifest.entrypoint !== CRAG_V2_ENTRY) {
    return invalidManifest('requires runtime=native and entrypoint=crag-v2')
  }
  if (!Array.isArray(manifest.capabilities) || CRAG_V2_CAPS.some((cap) => !manifest.capabilities.includes(cap))) {
    return packageError('crag_v2_capabilities', 'manifest is missing required capabilities')
  }
  if (!manifest.sha256 || typeof manifest.sha256 !== 'object' || Array.isArray(manifest.sha256)) {
    return invalidManifest('manifest sha256 map is missing')
  }
  const claude = resolveManifestClaudePath(manifest)
  if (!claude) {
    return invalidManifest('manifest officialClaude path is missing or invalid')
  }
  const official = manifest.officialClaude
  if ((v6 || targetArch === 'arm64') && !official) return invalidManifest('Missing signed officialClaude')
  const unbundledOfficial = official?.bundled === false
  if (unbundledOfficial && !allowUnbundledStore) {
    return invalidManifest('encrypted package authorization is invalid')
  }
  const expected = new Set(Object.keys(manifest.sha256))
  const requiredMembers = unbundledOfficial
    ? [CRAG_V2_ENTRY, 'crag-license-public.pem', 'crag-v2.payload.enc']
    : [CRAG_V2_ENTRY, claude.path, 'crag-license-public.pem', 'crag-v2.payload.enc']
  for (const required of requiredMembers) {
    if (!expected.has(required)) {
      return invalidManifest(`manifest does not hash ${required}`)
    }
  }
  // Ensure the manifest references at most one `claude-code-<semver>` directory.
  for (const rel of expected) {
    if (rel.startsWith('claude-code-') && !rel.startsWith(`${claude.dir}/`)) {
      return invalidManifest(`manifest mixes multiple official Claude versions: ${rel}`)
    }
  }
  const present = new Set(listed.filter((rel) => rel !== 'manifest.json'))
  for (const rel of expected) {
    if (!safeCragMemberPath(rel)) {
      return invalidManifest(`manifest path is unsafe: ${rel}`)
    }
    if (!/^[a-f0-9]{64}$/.test(manifest.sha256[rel])) {
      return invalidManifest('hashes must be lowercase SHA-256')
    }
    if (
      rel === 'crag-v2-core' ||
      /(?:^|\/)(?:src|node_modules)(?:\/|$)/.test(rel) ||
      /\.(?:[cm]?js|rs|pem\.key)$/.test(rel) ||
      /(?:private|payload-key|crag-license(?:\.exe)?$)/i.test(rel)
    ) {
      return invalidManifest('package contains prohibited plaintext or supplier material')
    }
    if (!present.has(rel)) return packageError('crag_v2_hash_mismatch', `package missing ${rel}`)
  }
  for (const rel of present) {
    if (!expected.has(rel)) {
      // A running slot may still exec the previous official Claude path.
      if (allowPreviousClaude && retainedClaudePath(rel, claude.path)) continue
      return packageError('crag_v2_hash_mismatch', `package has unlisted file ${rel}`)
    }
    const file = path.join(dir, rel)
    const { digest, head: body, size } = memberDigest(file)
    if (digest !== manifest.sha256[rel]) {
      return packageError('crag_v2_hash_mismatch', `hash mismatch: ${rel}`)
    }
    const requiredElf = rel === CRAG_V2_ENTRY || (!unbundledOfficial && rel === claude.path)
    if (requiredElf || body.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))) {
      if (!requiredElf)
        return invalidManifest('may only ship the native bootstrap and separate official Claude executables')
      const machine = elf64ExecutableMachine(body)
      if (size < 64 || machine == null) {
        return packageError('crag_v2_elf_invalid', `requires a Linux ELF64 executable: ${rel}`)
      }
      if (machine !== (manifest.arch === 'amd64' ? 62 : 183)) {
        return packageError('crag_v2_arch_mismatch', `ELF machine does not match ${manifest.arch}: ${rel}`)
      }
      if (requiredElf && !(fs.statSync(file).mode & 0o111)) {
        return packageError('crag_v2_elf_invalid', `executable permission is missing: ${rel}`)
      }
    }
  }
  let verifiedExternalClaudeBin = null
  try {
    const auth = manifest.authorization
    const payload = manifest.payload
    const pem = fs.readFileSync(path.join(dir, 'crag-license-public.pem'), 'utf8')
    if (!/^-----BEGIN PUBLIC KEY-----\s+[A-Za-z0-9+/=\r\n]+-----END PUBLIC KEY-----\s*$/.test(pem))
      throw new Error('public key')
    const pub = crypto.createPublicKey(pem)
    const raw = pub.export({ format: 'der', type: 'spki' }).subarray(-32)
    if (
      pub.asymmetricKeyType !== 'ed25519' ||
      auth?.scheme !== 'ed25519-x25519-v1' ||
      auth.product !== 'crag-v2' ||
      !decodeLicenseBytes(auth.public_key, 32).equals(raw) ||
      auth.public_key_id !== crypto.createHash('sha256').update(raw).digest('hex') ||
      payload?.path !== 'crag-v2.payload.enc' ||
      payload.format !== 'CRAGV2E1' ||
      payload.algorithm !== 'aes-256-gcm' ||
      ![payload.key_id, payload.plaintext_sha256, payload.ciphertext_sha256].every(isSha256Hex) ||
      payload.ciphertext_sha256 !== manifest.sha256[payload.path]
    )
      throw new Error('metadata')
    if (expectedIssuerPublicKeyId && auth.public_key_id !== expectedIssuerPublicKeyId) {
      return packageError('crag_v2_identity_mismatch', 'issuer public key id does not match expected identity')
    }
    if (expectedPayloadKeyId && payload.key_id !== expectedPayloadKeyId) {
      return packageError('crag_v2_identity_mismatch', 'payload key id does not match expected identity')
    }
    // Header only: the member loop above already hashed it against the manifest.
    const { head, size } = memberDigest(path.join(dir, payload.path))
    if (size <= 36 || head.subarray(0, 8).toString('ascii') !== 'CRAGV2E1') throw new Error('payload')
    const signed = {
      product: 'crag-v2',
      format: payload.format,
      algorithm: payload.algorithm,
      key_id: payload.key_id,
      plaintext_sha256: payload.plaintext_sha256,
      ciphertext_sha256: payload.ciphertext_sha256,
    }
    if (
      !crypto.verify(
        null,
        Buffer.concat([Buffer.from('CRAG-PAYLOAD-V1\0'), Buffer.from(JSON.stringify(signed))]),
        pub,
        decodeLicenseBytes(payload.signature, 64),
      )
    )
      throw new Error('signature')
    if (official) {
      if (official.bundled !== undefined && typeof official.bundled !== 'boolean') {
        throw new Error('official_claude_unbundled')
      }
      const digest = unbundledOfficial ? official.sha256 : manifest.sha256[claude.path]
      const signed = official.signature !== undefined
      const needsDigest = v6 || targetArch === 'arm64' || official.bundled === true || unbundledOfficial || official.sha256 !== undefined || signed
      if (needsDigest && (!isSha256Hex(official.sha256) || official.sha256 !== digest)) {
        throw new Error('official_claude_sha256')
      }
      if (needsDigest) {
        const signedOfficial = {
          product: 'crag-v2',
          arch: manifest.arch,
          version: claude.version,
          path: claude.path,
          sha256: digest,
        }
        if (
          !crypto.verify(
            null,
            Buffer.concat([Buffer.from('CRAG-OFFICIAL-CLAUDE-V1\0'), Buffer.from(JSON.stringify(signedOfficial))]),
            pub,
            decodeLicenseBytes(official.signature, 64),
          )
        ) {
          throw new Error('official_claude_signature')
        }
      }
      if (unbundledOfficial) {
        const storeRoot = resolveHostSharedStoreDir('', { sharedClaudeStoreRoot })
        if (!storeRoot) {
          return packageError(
            'crag_v2_shared_store_missing',
            'unbundled officialClaude requires a configured read-only shared store root',
          )
        }
        const versionsPrefix = path.join(storeRoot, 'claude', 'versions')
        const candidateBin = externalClaudeBin || path.join(versionsPrefix, claude.version, 'claude')
        const pathCheck = validateReadOnlyNoFollowPath(candidateBin, versionsPrefix, {
          requireExecutable: true,
          requireNotWritable: requireReadOnlyExternal,
        })
        if (!pathCheck.ok) {
          return { ok: false, code: pathCheck.code, error: pathCheck.error }
        }
        const { digest: extDigest, head: extHead, size: extSize } = memberDigest(pathCheck.path)
        const machine = elf64ExecutableMachine(extHead)
        if (extSize < 64 || machine == null) {
          return packageError(
            'crag_v2_elf_invalid',
            `shared store official Claude must be a Linux ELF64 executable: ${pathCheck.path}`,
          )
        }
        if (machine !== (manifest.arch === 'amd64' ? 62 : 183)) {
          return packageError(
            'crag_v2_arch_mismatch',
            `shared store official Claude arch does not match ${manifest.arch}`,
          )
        }
        if (extDigest !== official.sha256) {
          return packageError(
            'crag_v2_hash_mismatch',
            `shared store official Claude SHA-256 mismatch: ${pathCheck.path}`,
          )
        }
        verifiedExternalClaudeBin = pathCheck.path
      }
    }
  } catch {
    return invalidManifest('encrypted package authorization is invalid')
  }
  return {
    ok: true,
    manifest,
    claudePath: claude.path,
    claudeVersion: claude.version,
    bundledClaude: !unbundledOfficial,
    ...(verifiedExternalClaudeBin ? { externalClaudeBin: verifiedExternalClaudeBin } : {}),
  }
}

export function retainedClaudePath(rel, currentPath = '') {
  const relStr = String(rel || '')
  const slash = relStr.indexOf('/')
  if (slash <= 0) return false
  const top = relStr.slice(0, slash)
  if (!CRAG_CLAUDE_DIR_RE.test(top)) return false
  const current = String(currentPath || '').split('/')[0]
  return !current || top !== current
}
