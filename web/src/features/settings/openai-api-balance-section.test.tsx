import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { OpenaiApiBalanceSection } from './openai-api-balance-section'

describe('account API balance refresh settings', () => {
  it('shows the default interval and preserves explicit manual-only zero', () => {
    const defaults = renderToStaticMarkup(
      <OpenaiApiBalanceSection value={{}} onChange={() => {}} />
    )
    expect(defaults).toContain('每 10 分钟')
    expect(defaults).toContain('value="10"')
    const manual = renderToStaticMarkup(
      <OpenaiApiBalanceSection
        value={{ balance_refresh_interval_minutes: 0 }}
        onChange={() => {}}
      />
    )
    expect(manual).toContain('仅手动刷新')
    expect(manual).toContain('value="0"')
    expect(manual).toContain('min="0"')
    expect(manual).toContain('max="1440"')
  })

  it('is editable with OAuth routing disabled and disables editing only while saving', () => {
    const props = {
      value: { balance_refresh_interval_minutes: 30 },
      onChange: () => {},
    }
    const active = renderToStaticMarkup(<OpenaiApiBalanceSection {...props} />)
    const intervalInput = active.match(
      /<input[^>]*aria-label="余额刷新间隔（分钟）"[^>]*>/
    )?.[0]
    expect(active).toContain('每 30 分钟')
    expect(intervalInput).toBeTruthy()
    expect(intervalInput).not.toContain(' disabled=""')
    const saving = renderToStaticMarkup(
      <OpenaiApiBalanceSection {...props} saving />
    )
    expect(
      saving.match(/<input[^>]*aria-label="余额刷新间隔（分钟）"[^>]*>/)?.[0]
    ).toContain(' disabled=""')
  })
})
