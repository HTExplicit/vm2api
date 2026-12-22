/** Panel `计费` tab payload: effective prices, sources, overrides and catalog health. */
import { getPolicyCatalogIds } from '../protocol/model-policy.mjs'
import { getGptPolicyCatalogIds, listImageToolModels } from '../protocol/gpt-model-policy.mjs'
import { getGeminiPolicyCatalogIds } from '../protocol/gemini-model-policy.mjs'
import { SUBSCRIPTION_ALLOWANCE_RATES, subscriptionAllowanceBand } from './pricing.mjs'
import { readCatalogSync } from './catalog-monitor.mjs'
import { getModelsDevStatus, listPriceCatalog, listPriceOverrides, resolvePrice } from './price-catalog.mjs'

function policyPrices() {
  const ids = [
    ...getPolicyCatalogIds(),
    ...getGptPolicyCatalogIds(),
    ...getGeminiPolicyCatalogIds(),
    ...listImageToolModels().map((m) => m.id),
  ]
  const out = {}
  for (const id of ids) {
    const hit = resolvePrice(id)
    out[id] = hit ? { id: hit.id, source: hit.source, effective: hit.price } : null
  }
  return out
}

export function buildPricing({ requestLog = null } = {}) {
  const policy = policyPrices()
  const inPolicy = new Set([...Object.keys(policy), ...Object.values(policy).flatMap((row) => (row ? [row.id] : []))])
  let unpriced = []
  try {
    unpriced = requestLog?.repo?.unpricedModels?.() || []
  } catch {
    unpriced = []
  }
  return {
    models: listPriceCatalog().map((entry) => ({ ...entry, in_policy: inPolicy.has(entry.id) })),
    siwc_allowance_rates: [...SUBSCRIPTION_ALLOWANCE_RATES].flatMap(([model, rates]) => {
      const resolved = resolvePrice(model)
      // The subscription multiplier can be known before the first catalog sync.
      const thresholds = resolved?.price.tiers?.map((tier) => tier.above) || []
      return [null, ...thresholds].flatMap((above, i) =>
        Object.entries(rates).map(([tier, multiplier]) => {
          const band = resolved && subscriptionAllowanceBand(resolved, above == null ? 0 : above + 1, multiplier)
          return { model, tier, multiplier, above, through: thresholds[i] ?? null, rates: band?.rates ?? null }
        }),
      )
    }),
    models_dev: getModelsDevStatus(),
    overrides: listPriceOverrides(),
    unpriced,
    policy,
    catalog_sync: readCatalogSync(),
  }
}
