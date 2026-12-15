// Publish the in-flight close before running anything that can call back into
// the owner. A failed close can then be retried after every joiner settles.
export function shareClose(owner, perform) {
  if (owner.closing) return owner.closing
  const result = Promise.withResolvers()
  owner.closing = result.promise.finally(() => {
    owner.closing = null
  })
  try {
    result.resolve(perform())
  } catch (error) {
    result.reject(error)
  }
  return owner.closing
}
