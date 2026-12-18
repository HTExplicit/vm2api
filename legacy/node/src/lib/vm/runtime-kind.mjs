import { isCodexVm } from './vm-kind.mjs'

export const RUNTIME_DOCKER = 'docker'
export const RUNTIME_KVM = 'kvm'
export const RUNTIME_HOST = 'host'

const KVM_ALIASES = new Set(['kvm', 'qemu', 'libvirt'])
const HOST_ALIASES = new Set(['host', 'host-kernel'])

/** Normalize an explicit runtime string to `'docker' | 'kvm' | 'host'`, or `fallback`. */
export function normalizeRuntimeType(raw, fallback = null) {
  const s = String(raw || '')
    .trim()
    .toLowerCase()
  if (!s) return fallback
  if (KVM_ALIASES.has(s)) return RUNTIME_KVM
  if (HOST_ALIASES.has(s)) return RUNTIME_HOST
  if (s === RUNTIME_DOCKER) return RUNTIME_DOCKER
  return fallback
}

/** Slot hypervisor kind. Default docker so existing vm.json keeps working. */
export function runtimeKind(vm = {}) {
  return normalizeRuntimeType(vm?.runtime?.type || vm?.runtime_type || '', RUNTIME_DOCKER)
}

export function isKvmRuntime(vm) {
  return runtimeKind(vm) === RUNTIME_KVM
}

export function isHostRuntime(vm) {
  return runtimeKind(vm) === RUNTIME_HOST
}

export function isHostCodexSlot(vm) {
  return isCodexVm(vm) && isHostRuntime(vm)
}

/** Explicit host slots use the host kernel. Legacy slots retain their container by default. */
export function usesHostCodexRuntime(vm, { env = process.env } = {}) {
  if (!isCodexVm(vm)) return false
  if (isHostRuntime(vm)) return true
  return String(env?.KIN_CODEX_REQUIRE_VM || '').trim() === '0'
}
