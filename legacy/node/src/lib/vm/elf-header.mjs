/** e_machine of a supported Linux ELF64 executable header, or null for a malformed header. */
export function elf64ExecutableMachine(head) {
  if (
    head.length < 64 ||
    head.readUInt32BE(0) !== 0x7f454c46 ||
    head[4] !== 2 ||
    head[5] !== 1 ||
    head[6] !== 1 ||
    ![2, 3].includes(head.readUInt16LE(16))
  )
    return null
  return head.readUInt16LE(18)
}
