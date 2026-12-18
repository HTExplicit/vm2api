export const MESSAGES = {
  license_required: 'Activate a CRAG registration code for this VM before using CRAG.',
  license_expired: 'The CRAG license has expired. Activate a renewed registration code.',
  license_not_yet_valid: 'The CRAG license is not yet valid. Check the UTC clock and activation date.',
  license_invalid: 'The CRAG registration code or device data is invalid.',
  license_binding_mismatch: 'This CRAG registration code belongs to a different VM or device.',
  license_crag_host_over_quota: 'This VM exceeds the CRAG host subscription seat limit.',
  license_payload_key_mismatch:
    'The signed registration is for a different CRAG package. Request a grant for this package.',
  license_unconfigured: 'CRAG requires a configured encrypted native package and private Linux runtime storage.',
  license_redeem_unavailable: 'This online device voucher cannot be redeemed.',
  license_redeem_conflict: 'This voucher has already been bound to another device or payload.',
  payload_key_conflict: 'This voucher or slot conflicts with a different CRAG package key.',
  issuer_mismatch: 'CRAG Authority does not recognize the target package issuer.',
  payload_key_unknown: 'CRAG Authority does not have the target package payload key.',
  license_redeem_target_changed: 'The target slot, package or license changed. Restore the original target and retry.',
  license_redeem_subscription:
    'This slot uses a host subscription. Its permit cannot be replaced by device redemption.',
  license_redeem_service: 'CRAG Authority is unavailable. Retry the same voucher on this slot.',
}

export class CragLicenseError extends Error {
  constructor(code, status = 403) {
    super(MESSAGES[code] || MESSAGES.license_invalid)
    this.code = MESSAGES[code] ? code : 'license_invalid'
    this.status = status
  }
}
export const fail = (code = 'license_invalid') => {
  throw new CragLicenseError(code)
}

export function decodeLicenseBytes(value, length) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)) fail()
  const bytes = Buffer.from(value, 'base64url')
  if ((length != null && bytes.length !== length) || bytes.toString('base64url') !== value) fail()
  return bytes
}
