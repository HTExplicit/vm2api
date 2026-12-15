/** GPT chat ids. No I/O. */

export const SKIP_GPT =
  /^(whisper|tts-|dall-e|chatgpt-image|gpt-image|text-embedding|text-moderation|omni-moderation|davinci|babbage|curie)/i

export const GPT_ID_PREFIX = /^gpt/i

// https://developers.openai.com/api/docs/guides/ultrafast-mode
const ULTRAFAST_MODELS = new Set(['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6-astra', 'gpt-6.1-sol'])

export function codexSpeedTier(value) {
  const tier = typeof value === 'string' ? value.trim().toLowerCase() : ''
  if (tier === 'priority' || tier === 'fast') return 'priority'
  return tier === 'ultrafast' ? tier : null
}

export function isAstraUltrafast(model, serviceTier) {
  const id = modelSlug(model || '').trim().toLowerCase()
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

// The catalog uses the final path component, including an empty trailing component.
export function modelSlug(model) {
  const raw = String(model)
  return raw.slice(raw.lastIndexOf('/') + 1)
}

// Synchronous catalog construction only. Inputs may change between calls.
export function catalogIndexes() {
  return { models: new Map(), keys: new Map(), allowlists: new Map(), policy: null }
}

// Short lists and individual requests stay linear.
export function catalogModel(models, id, indexes) {
  if (indexes && models?.length >= 16) {
    let byId = indexes.models.get(models)
    if (!byId) {
      byId = new Map()
      for (const row of models) {
        // Preserve the first match, even when a later row is visible.
        if (row == null) return models.find((entry) => entry.id === id)
        const key = row.id
        if (!byId.has(key)) byId.set(key, row)
      }
      indexes.models.set(models, byId)
    }
    return byId.get(id)
  }
  return models?.find((row) => row.id === id)
}
