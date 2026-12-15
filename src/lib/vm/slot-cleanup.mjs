import fs from 'node:fs'
import path from 'node:path'
import { isValidVmId, vmLockBusy } from './vm-file.mjs'

function problem(code, message) {
  return Object.assign(new Error(message), { code })
}

function slotRoot(projectRoot) {
  const root = path.resolve(projectRoot, 'vms')
  if (fs.lstatSync(root).isSymbolicLink()) throw problem('slot_cleanup_path', '槽目录不能是符号链接')
  return root
}

/** Count real files only. Symlinks are unlinked, never followed into shared data. */
export function slotFileBytes(file) {
  const stat = fs.lstatSync(file)
  if (stat.isSymbolicLink()) return stat.size
  if (!stat.isDirectory()) return stat.size
  return fs.readdirSync(file).reduce((total, name) => total + slotFileBytes(path.join(file, name)), 0)
}

export function slotOwnedFiles({ projectRoot, vmId, includeRecord = false }) {
  if (!projectRoot || !isValidVmId(vmId)) throw problem('invalid_vm_id', 'invalid slot id')
  const root = slotRoot(projectRoot)
  const temporary = fs.readdirSync(root).filter((name) => {
    const prefix = `.${vmId}-keep-`
    return name.startsWith(prefix) && /^[A-Za-z0-9]{6}$/.test(name.slice(prefix.length))
  })
  return [vmId, `${vmId}-chat.json`, ...(includeRecord ? [`${vmId}.json`] : []), ...temporary]
    .map((name) => {
      const file = path.resolve(root, name)
      if (path.dirname(file) !== root) throw problem('slot_cleanup_path', '槽文件不在预期目录')
      return file
    })
    .filter((file) => fs.existsSync(file) || fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink())
}

/** Caller stops the slot/browser first; a reset holding its VM lock must finish. */
export function cleanupVmFiles({
  projectRoot,
  vmId,
  resetInProgress = vmLockBusy(path.join(projectRoot, 'vms', `${vmId}.json`)),
}) {
  if (resetInProgress) throw problem('slot_cleanup_busy', '槽位正在重建，请稍后删除')
  const files = slotOwnedFiles({ projectRoot, vmId })
  let bytes = 0
  let removed = 0
  for (const file of files) {
    const size = slotFileBytes(file)
    try {
      fs.rmSync(file, { recursive: true, force: false })
    } catch (error) {
      throw Object.assign(problem('slot_cleanup_failed', `槽位文件清理失败 (${error.code || 'io_error'})`), {
        removed,
        reclaimed_bytes: bytes,
      })
    }
    bytes += size
    removed += 1
  }
  return { removed, reclaimed_bytes: bytes }
}

/** Limited to slot directories/sidecars created by this application. */
export function findSlotResidue({
  projectRoot,
  registeredIds,
  referencedIds = [],
  containerIds = [],
  kernelProcesses = [],
}) {
  const root = slotRoot(projectRoot)
  const before = fs.lstatSync(root, { bigint: true })
  if (!before.isDirectory()) throw problem('slot_cleanup_path', '槽目录不是文件夹')
  const registered = new Set(registeredIds)
  const live = new Set(registered)
  const filesById = new Map()
  const blocked = new Set()
  const unresolved = []
  function block(vmId, reason) {
    blocked.add(vmId)
    unresolved.push({ vmId, reason })
  }
  for (const id of containerIds) {
    live.add(id)
    if (!registered.has(id)) block(id, 'container_without_registered_slot')
  }
  // One directory snapshot per audit. The deletion path still uses a fresh
  // slotOwnedFiles lookup. Keep home and sidecar ahead of the reset stashes.
  for (const name of fs.readdirSync(root)) {
    const chat = name.endsWith('-chat.json')
    const stash = name.startsWith('.') && name.match(/^\.([A-Za-z0-9_-]+)-keep-[A-Za-z0-9]{6}$/)
    const id = chat ? name.slice(0, -10) : stash ? stash[1] : name
    if (!isValidVmId(id) || live.has(id)) continue
    const file = path.join(root, name)
    const paths = filesById.get(id) ?? [null, null]
    if (chat) paths[1] = file
    else if (stash) paths.push(file)
    else {
      const stat = fs.lstatSync(file)
      if (!stat.isDirectory() || stat.isSymbolicLink()) {
        block(id, 'unrecognized_slot_path')
        continue
      }
      const owned =
        fs.existsSync(path.join(file, 'codex-credentials.json')) ||
        (fs.existsSync(path.join(file, 'machine-id')) && fs.existsSync(path.join(file, 'cli-home'))) ||
        fs.existsSync(path.join(file, 'run', 'codex-kernel.json'))
      if (!owned) {
        block(id, 'missing_slot_identity')
        continue
      }
      paths[0] = file
    }
    filesById.set(id, paths)
  }
  for (const id of referencedIds) {
    if (typeof id === 'string' && isValidVmId(id) && !live.has(id) && !filesById.has(id)) filesById.set(id, [])
  }
  const bySlot = Map.groupBy(kernelProcesses, (p) => p.vmId)
  const candidates = []
  for (const [vmId, paths] of filesById) {
    if (blocked.has(vmId)) continue
    const processes = bySlot.get(vmId) ?? []
    if (processes.some((p) => !p.owned)) {
      block(vmId, 'unverified_process_owner')
      continue
    }
    const files = paths.filter(Boolean)
    const bytes = files.reduce((total, file) => total + slotFileBytes(file), 0)
    candidates.push({ vmId, files, bytes, processes })
  }
  for (const id of bySlot.keys()) {
    if (!live.has(id) && !filesById.has(id) && !blocked.has(id)) block(id, 'process_without_verified_slot_files')
  }
  const after = fs.lstatSync(root, { bigint: true })
  if (['dev', 'ino', 'mtimeNs', 'ctimeNs'].some((k) => before[k] !== after[k]))
    throw problem('slot_cleanup_changed', '槽目录已变化，请重新检查')
  return { candidates, unresolved }
}

/** Current slot associations only. Never decode credentials or historical logs. */
export function slotResidueReferences(db, registeredIds) {
  const live = new Set(registeredIds)
  const tables = new Set(
    db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((row) => row.name),
  )
  const references = new Map()
  for (const [table, column, kind] of [
    ['slot_browser_profiles', 'vm_id', 'profiles'],
    ['openai_api_accounts', 'vm_id', 'accounts'],
    ['api_endpoint_keys', 'source_vm_id', 'keys'],
  ]) {
    if (!tables.has(table)) continue
    for (const row of db
      .prepare(`SELECT ${column} AS vm_id, COUNT(*) AS count FROM ${table} WHERE ${column} != '' GROUP BY ${column}`)
      .all()) {
      if (!isValidVmId(row.vm_id) || live.has(row.vm_id)) continue
      const record = references.get(row.vm_id) || { profiles: 0, accounts: 0, keys: 0 }
      record[kind] = row.count
      references.set(row.vm_id, record)
    }
  }
  return references
}
