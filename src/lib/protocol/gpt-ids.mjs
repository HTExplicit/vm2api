/** GPT chat ids. No I/O. */

export const SKIP_GPT =
  /^(whisper|tts-|dall-e|chatgpt-image|gpt-image|text-embedding|text-moderation|omni-moderation|davinci|babbage|curie)/i

export const GPT_ID_PREFIX = /^gpt/i

// https://developers.openai.com/api/docs/guides/ultrafast-mode
export const GPT62_SPEED_MODELS = ['gpt-6.2-sol', 'gpt-6.2-astra']
const ULTRAFAST_MODELS = new Set([...GPT62_SPEED_MODELS, 'gpt-6-astra', 'gpt-6.1-sol'])

export function gpt62SpeedModelId(model) {
  const id = String(model || '').split('/').at(-1).trim().toLowerCase()
  return GPT62_SPEED_MODELS.includes(id) ? id : null
}

export function isAstraUltrafast(model, serviceTier) {
  const id = String(model || '').split('/').at(-1).trim().toLowerCase()
  return id === 'gpt-6.2-astra-ultrafast' ||
    (id === 'gpt-6.2-astra' && String(serviceTier || '').trim().toLowerCase() === 'ultrafast')
}

export function isPublishedGptUltrafastModel(id) {
  return ULTRAFAST_MODELS.has(id)
}

export function isGptSeriesId(id) {
  const s = String(id || '').trim()
  return GPT_ID_PREFIX.test(s) && !SKIP_GPT.test(s)
}

/** ChatGPT 网页目录里的 wm / luna-wm 变体，Codex 账号请求会 400。gpt-6-luna 是正式模型。 */
export function isSyncableGptCatalogId(id) {
  const slug = String(id || '').trim()
  if (!isGptSeriesId(slug)) return false
  if (/luna-wm/i.test(slug) || /(?:^|[-_])wm(?:[-_]|$)/i.test(slug)) return false
  return true
}
