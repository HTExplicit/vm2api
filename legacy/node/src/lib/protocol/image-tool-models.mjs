/**
 * GPT image models served through `/v1/images/*` and the Responses `image_generation` tool.
 * Not chat models: SKIP_GPT keeps them out of chat routing and the GPT chat catalog. No I/O.
 */

export const IMAGE_TOOL_MODELS = Object.freeze([
  Object.freeze({
    id: 'gpt-image-2.6-flare',
    display_name: 'GPT Image 2.6 Flare',
    snapshots: Object.freeze([]),
    upstream_default: true,
    sort: 10,
  }),
  Object.freeze({
    id: 'gpt-image-2.6-sunburst',
    display_name: 'GPT Image 2.6 Sunburst',
    snapshots: Object.freeze([]),
    upstream_default: false,
    sort: 20,
  }),
  Object.freeze({
    id: 'gpt-image-2.5-flare',
    display_name: 'GPT Image 2.5 Flare',
    snapshots: Object.freeze(['gpt-image-2.5-flare-2026-09-08']),
    upstream_default: false,
    sort: 30,
  }),
  Object.freeze({
    id: 'gpt-image-2.5-sunburst',
    display_name: 'GPT Image 2.5 Sunburst',
    snapshots: Object.freeze(['gpt-image-2.5-sunburst-2026-09-08']),
    upstream_default: false,
    sort: 40,
  }),
  Object.freeze({
    id: 'gpt-image-2',
    display_name: 'GPT Image 2',
    snapshots: Object.freeze(['gpt-image-2-2026-04-21']),
    upstream_default: false,
    sort: 50,
  }),
])

const CANONICAL = new Map()
const IMAGE_IDS = new Set(IMAGE_TOOL_MODELS.map((model) => model.id))
export const DEFAULT_IMAGE_MAPPINGS = Object.freeze({ 'gpt-image-2': 'gpt-image-2.6-sunburst' })

// Each lookup is a single hop. Dated snapshots always retain the caller's exact version.
export function mappedImageModel(id, mappings = DEFAULT_IMAGE_MAPPINGS) {
  const bare = id.trim().split('/').filter(Boolean).pop()?.toLowerCase()
  return IMAGE_IDS.has(bare) && Object.hasOwn(mappings, bare) ? mappings[bare] : id
}

export function imageMappingProblem(mappings, enabled) {
  if (!mappings || typeof mappings !== 'object' || Array.isArray(mappings)) return '图像映射必须是对象'
  for (const [source, target] of Object.entries(mappings)) {
    if (!IMAGE_IDS.has(source) || !IMAGE_IDS.has(target)) return '仅可在已登记的 GPT 图像模型之间映射'
    if (enabled?.[target]?.enabled === false) return '图像映射目标已停用，请先恢复直通或更换目标'
    const seen = new Set([source])
    let cursor = target
    while (Object.hasOwn(mappings, cursor)) {
      if (seen.has(cursor)) return '图像模型映射不能形成循环'
      seen.add(cursor)
      cursor = mappings[cursor]
    }
  }
  return null
}
for (const model of IMAGE_TOOL_MODELS) {
  CANONICAL.set(model.id, model.id)
  for (const snapshot of model.snapshots) CANONICAL.set(snapshot, model.id)
}

/** Canonical id for a known image model or one of its snapshots; null otherwise. */
export function canonicalImageToolModel(id) {
  const raw = String(id || '').trim()
  if (!raw) return null
  const bare = raw.split('/').filter(Boolean).pop() || raw
  return CANONICAL.get(bare.toLowerCase()) || null
}

/** `tools[]` entries that ask for the hosted image generation tool. */
export function imageGenerationTools(body) {
  const tools = Array.isArray(body?.tools) ? [...body.tools] : []
  if (Array.isArray(body?.input)) {
    for (const item of body.input) {
      if (item?.type === 'additional_tools' && Array.isArray(item.tools)) {
        for (const tool of item.tools) tools.push(tool)
      }
    }
  }
  return tools.filter((tool) => tool?.type === 'image_generation' || tool?.type === 'image_gen')
}
