// Append to the historical vm-scheduling-cell.test.tsx to use its renderer.
it('6d6800ba0 mode, accessible description, selection and filled blocks agree at every level', () => {
  role.admin = true
  for (const mode of ['auto', 'manual'] as const) {
    const auto = mode === 'auto'
    for (let level = 1; level <= 10; level++) {
      const html = render({ schedule_level: level, schedule_level_mode: mode })
      expect(html).toContain('aria-description="' + (auto ? '自动' : '手动') + '调度优先级，当前等级 ' + level + '"')
      expect(html).toContain('aria-label="slot-a 自动调度优先级" aria-pressed="' + auto + '"')
      const blocks = [...html.matchAll(/<button[^>]*aria-label="slot-a 调度优先级 (\d+)"[^>]*>.*?<\/button>/g)]
      expect(blocks).toHaveLength(10)
      for (const [i, [block, label]] of blocks.entries()) {
        expect(Number(label)).toBe(i + 1)
        expect(block).toContain('aria-pressed="' + (!auto && i + 1 === level) + '"')
        expect(block.includes('bg-sky-600')).toBe(!auto && i < level)
        expect(block.includes('--status-ok-solid')).toBe(auto && i < level)
      }
    }
  }
})
