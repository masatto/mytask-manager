import promptMd from '../../../tools/plan-import/PROMPT.md?raw'
import { buildPlanPrompt } from './planPrompt.ts'
import { readPlanText } from './planText.ts'

describe('buildPlanPrompt', () => {
  it('今あるエリアと今日の日付を埋め込む', () => {
    const prompt = buildPlanPrompt({ areaNames: ['Project', 'Study'], today: '2026-12-16' })
    expect(prompt).toContain('使えるエリア: Project / Study')
    expect(prompt).toContain('今日の日付: 2026-12-16')
  })

  it('JSON の例は、エリアと日付を入れればそのまま取り込める形になっている', () => {
    const prompt = buildPlanPrompt({ areaNames: ['Study'], today: '2026-12-16' })
    const example = prompt.split('```json\n')[1].split('```')[0]
    const filled = example.replaceAll('YYYY-MM-DD', '2027-01-10').replace('"エリア名"', '"Study"')
    const result = readPlanText(filled)
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.plan.tasks).toHaveLength(1)
      expect(result.plan.rules).toHaveLength(2)
    }
  })

  it('tools/plan-import/PROMPT.md の本文と同じ内容になっている', () => {
    const body = promptMd.split('---- ここから下をコピーして貼り付ける ----\n\n')[1].split('\n\n---- ここまで ----')[0]
    const expected = buildPlanPrompt({
      areaNames: ['【Orbit のサイドバーで確認して書く】'],
      today: '【今日の日付を書く】',
    })
    expect(body).toBe(expected)
  })
})
