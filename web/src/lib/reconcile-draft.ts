function sameValue(left: unknown, right: unknown): boolean {
  return (
    Object.is(left, right) ||
    (Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((value, i) => Object.is(value, right[i])))
  )
}

/** Merge a server refresh into a flat form draft. Arrays are ordered field values. */
export function reconcileDraft<T extends object>(
  local: T,
  previous: T,
  incoming: T,
  linked: readonly (keyof T)[] = []
): T {
  const own = (record: T, key: keyof T) =>
    Object.prototype.hasOwnProperty.call(record, key)
  const equal = (a: T, b: T, key: keyof T) =>
    own(a, key) === own(b, key) && sameValue(a[key], b[key])
  const keepGroup = linked.some((key) => !equal(local, previous, key))
  let result = local
  const keys = new Set([
    ...Object.keys(previous),
    ...Object.keys(incoming),
  ] as (keyof T)[])
  for (const key of keys) {
    if (equal(previous, incoming, key) || !equal(local, previous, key)) continue
    if (keepGroup && linked.includes(key)) continue
    if (result === local) result = { ...local }
    if (own(incoming, key)) result[key] = incoming[key]
    else delete result[key]
  }
  return result
}
