import { screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { readPlanText } from '../lib/planText.ts'
import { EMPTY_COUNTS, installFakeApi } from '../test/fakeApi.ts'
import { renderApp } from '../test/renderApp.tsx'

const AREAS = {
  status: 200,
  body: {
    items: [
      { id: 1, name: 'Project', color: 'blue', taskCount: 0, ruleCount: 0 },
      { id: 3, name: 'Study', color: 'orange', taskCount: 0, ruleCount: 0 },
    ],
  },
}

const PLAN_TEXT = `分割結果です。

\`\`\`json
{
  "area": "study",
  "tasks": [
    { "title": "expense-flow Step1: 準備", "memo": "目安 3h", "dueDate": "2026-10-20", "priority": "HIGH",
      "subtasks": [{ "title": "環境を作る", "done": true }, { "title": "型を書く" }] },
    { "title": "expense-flow Step2: 実装", "dueDate": "2026-10-21", "subtasks": [] }
  ]
}
\`\`\`
`

const PREVIEW = {
  created: 1,
  updated: 0,
  skipped: 1,
  rulesCreated: 0,
  rulesSkipped: 0,
  rules: [],
  tasks: [
    {
      action: 'CREATE',
      id: null,
      title: 'expense-flow Step1: 準備',
      dueDate: '2026-10-20',
      dueTime: null,
      priority: 'HIGH',
      done: false,
      subtasks: [
        { title: '環境を作る', done: true },
        { title: '型を書く', done: false, estimateMinutes: null, dueDate: '2026-10-20', scheduled: true },
      ],
    },
    {
      action: 'SKIP_DUPLICATE',
      id: null,
      title: 'expense-flow Step2: 実装',
      dueDate: '2026-10-21',
      dueTime: null,
      priority: 'MEDIUM',
      done: false,
      subtasks: [],
    },
  ],
}

describe('計画の取り込みの JSON の読み取り', () => {
  test('コードブロックや前後の説明文があっても JSON を取り出す', () => {
    const result = readPlanText(PLAN_TEXT)
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.plan.areaName).toBe('study')
      expect(result.plan.tasks).toHaveLength(2)
    }
  })

  test('JSON が無い・壊れている・形が違うときは理由を返す', () => {
    expect(readPlanText('こんにちは')).toEqual({ ok: false, errors: [expect.stringContaining('JSON が見つかりません')] })
    expect(readPlanText('{ "tasks": [ ')).toEqual({ ok: false, errors: [expect.stringContaining('JSON が見つかりません')] })
    expect(readPlanText('{ "tasks": [ } ')).toEqual({ ok: false, errors: [expect.stringContaining('JSON として読めません')] })
    const wrong = readPlanText('{"tasks":[{"memo":"x","subtasks":[{"title":1}]}]}')
    expect(wrong.ok).toBe(false)
    if (!wrong.ok) {
      expect(wrong.errors).toEqual([
        expect.stringMatching(/^tasks\[0\]\.title：/),
        expect.stringMatching(/^tasks\[0\]\.subtasks\[0\]\.title：/),
      ])
    }
  })
})

describe('S6 計画の取り込み', () => {
  test('貼り付けた JSON を確認し、エリア名を当てはめて登録する', async () => {
    const { requests } = installFakeApi({
      'GET /tasks/counts': () => EMPTY_COUNTS,
      'GET /areas': () => AREAS,
      'POST /plan-import?dryRun=true': () => ({ status: 200, body: PREVIEW }),
      'POST /plan-import?dryRun=false': () => ({ status: 200, body: { ...PREVIEW, created: 1 } }),
    })
    renderApp('/plan')
    const user = userEvent.setup()

    await user.click(await screen.findByLabelText(/コードブロックの前後/))
    await user.paste(PLAN_TEXT)
    await user.click(screen.getByRole('button', { name: '内容を確認' }))

    const rows = await screen.findByRole('list', { name: '登録する内容' })
    const items = within(rows).getAllByRole('listitem').filter((li) => li.parentElement === rows)
    expect(items).toHaveLength(2)
    expect(items[0]).toHaveTextContent('登録expense-flow Step1: 準備')
    expect(items[0]).toHaveTextContent('期限 10/20(火) ・ 優先度 高')
    expect(items[0]).toHaveTextContent('サブタスク 2件（完了 1）')
    expect(items[1]).toHaveTextContent('飛ばす')
    expect(items[1]).toHaveTextContent('同じタイトルのタスクがあります')
    // 大文字小文字が違っても、今あるエリアに当てはめる
    expect(screen.getByLabelText('登録先のエリア')).toHaveValue('3')
    expect(requests.find((r) => r.path === '/plan-import?dryRun=true')?.body).toMatchObject({
      areaId: 3,
      scheduleSubtasks: true,
    })
    // 期限のないサブタスクには、取り込むときに割り振った期限を「（自動）」付きで見せる
    expect(items[0]).toHaveTextContent('型を書く10/20(火)（自動）')

    await user.selectOptions(screen.getByLabelText('登録先のエリア'), '未分類')
    await user.click(screen.getByRole('button', { name: '1件を登録' }))

    expect(await screen.findByText('1件を登録しました（同じタイトルの1件は飛ばしました）')).toBeInTheDocument()
    const registered = requests.find((r) => r.path === '/plan-import?dryRun=false')
    expect(registered?.body).toMatchObject({ areaId: null, tasks: [{ title: 'expense-flow Step1: 準備' }, {}] })
    expect(screen.getByLabelText(/コードブロックの前後/)).toHaveValue('')
    expect(screen.queryByRole('list', { name: '登録する内容' })).not.toBeInTheDocument()
  })

  test('無いエリア名なら知らせ、サーバーの入力エラーは項目ごとに出す', async () => {
    installFakeApi({
      'GET /tasks/counts': () => EMPTY_COUNTS,
      'GET /areas': () => AREAS,
      'POST /plan-import?dryRun=true': (req) => {
        const body = req.body as { tasks: { dueDate?: string }[] }
        return body.tasks[0]?.dueDate === '10/20'
          ? {
              status: 400,
              body: {
                code: 'VALIDATION_ERROR',
                message: '入力内容に誤りがあります',
                fieldErrors: [{ field: 'tasks[0].dueDate', message: '日付は YYYY-MM-DD で指定してください' }],
              },
            }
          : { status: 200, body: { ...PREVIEW, skipped: 0, tasks: [PREVIEW.tasks[0]] } }
      },
    })
    renderApp('/plan')
    const user = userEvent.setup()
    const textarea = await screen.findByLabelText(/コードブロックの前後/)

    await user.click(textarea)
    await user.paste('{"area":"Private","tasks":[{"title":"a"}]}')
    await user.click(screen.getByRole('button', { name: '内容を確認' }))
    expect(await screen.findByText('「Private」というエリアはありません。登録先を選んでください')).toBeInTheDocument()

    await user.clear(textarea)
    await user.paste('{"tasks":[{"title":"a","dueDate":"10/20"}]}')
    // 書き換えたら前の確認結果は消える
    expect(screen.queryByRole('list', { name: '登録する内容' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '内容を確認' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('tasks[0].dueDate：日付は YYYY-MM-DD で指定してください')
  })

  test('サブタスクの期限の割り振りは外せる', async () => {
    const { requests } = installFakeApi({
      'GET /tasks/counts': () => EMPTY_COUNTS,
      'GET /areas': () => AREAS,
      'POST /plan-import?dryRun=true': () => ({ status: 200, body: PREVIEW }),
    })
    renderApp('/plan')
    const user = userEvent.setup()

    const checkbox = await screen.findByRole('checkbox', { name: /期限のないサブタスクにも期限を割り振る/ })
    expect(checkbox).toBeChecked()
    await user.click(checkbox)
    await user.click(screen.getByLabelText(/コードブロックの前後/))
    await user.paste(PLAN_TEXT)
    await user.click(screen.getByRole('button', { name: '内容を確認' }))

    await screen.findByRole('list', { name: '登録する内容' })
    expect(requests.find((r) => r.path === '/plan-import?dryRun=true')?.body).toMatchObject({ scheduleSubtasks: false })
  })

  test('再計画では、同じタイトルの未完了タスクを更新できる', async () => {
    const preview = {
      ...PREVIEW,
      created: 0,
      updated: 1,
      skipped: 1,
      tasks: [
        {
          action: 'UPDATE',
          id: 7,
          title: 'expense-flow Step1: 準備',
          dueDate: '2026-10-27',
          dueTime: null,
          priority: 'HIGH',
          done: false,
          estimateMinutes: 180,
          subtasks: [
            { title: '環境を作る', action: 'KEEP', done: true, estimateMinutes: 60, dueDate: null, scheduled: false },
            { title: '型を書く', action: 'UPDATE', done: false, estimateMinutes: 60, dueDate: '2026-10-20', scheduled: true },
            { title: 'テストを書く', action: 'CREATE', done: false, estimateMinutes: 60, dueDate: '2026-10-27', scheduled: true },
          ],
        },
        { ...PREVIEW.tasks[1], estimateMinutes: 90 },
      ],
    }
    const { requests } = installFakeApi({
      'GET /tasks/counts': () => EMPTY_COUNTS,
      'GET /areas': () => AREAS,
      'POST /plan-import?dryRun=true': () => ({ status: 200, body: preview }),
      'POST /plan-import?dryRun=false': () => ({ status: 200, body: preview }),
    })
    renderApp('/plan')
    const user = userEvent.setup()

    const option = await screen.findByRole('checkbox', { name: /同じタイトルの未完了タスクは更新する/ })
    expect(option).not.toBeChecked()
    await user.click(option)
    await user.click(screen.getByLabelText(/コードブロックの前後/))
    await user.paste(PLAN_TEXT)
    await user.click(screen.getByRole('button', { name: '内容を確認' }))

    const rows = await screen.findByRole('list', { name: '登録する内容' })
    const items = within(rows).getAllByRole('listitem').filter((li) => li.parentElement === rows)
    expect(items[0]).toHaveTextContent('更新expense-flow Step1: 準備')
    expect(items[0]).toHaveTextContent('登録済みのタスクを更新します')
    expect(items[0]).toHaveTextContent('環境を作る（完了済み・そのまま）')
    expect(items[0]).toHaveTextContent('テストを書く（追加）')
    // 更新の設定では、飛ばすのは完了済みのものだけ
    expect(items[1]).toHaveTextContent('同じタイトルのタスクが完了済みです')
    // 合計は登録・更新するものだけ（飛ばす行の 90 分は数えない）
    expect(screen.getByText(/^目安の合計 /)).toHaveTextContent('目安の合計 3h ・ 最後の期限 10/27(火)')
    expect(requests.find((r) => r.path === '/plan-import?dryRun=true')?.body).toMatchObject({ updateExisting: true })

    await user.click(screen.getByRole('button', { name: '1件を更新' }))
    expect(await screen.findByText('1件を更新しました（同じタイトルの1件は飛ばしました）')).toBeInTheDocument()
    expect(requests.find((r) => r.path === '/plan-import?dryRun=false')?.body).toMatchObject({ updateExisting: true })
  })

  test('繰り返しも一緒に確認して登録できる', async () => {
    const ruleRow = {
      action: 'CREATE',
      id: null,
      title: '週次報告',
      pattern: { type: 'WEEKLY', daysOfWeek: ['MON', 'FRI'], dayOfMonth: null },
      startDate: '2026-10-14',
      endDate: '2026-11-30',
      dueTime: '17:00',
      priority: 'HIGH',
      estimateMinutes: 30,
      subtasks: [
        { title: '数字を集める', estimateMinutes: 20 },
        { title: '送る', estimateMinutes: null },
      ],
      nextDates: ['2026-10-16', '2026-10-19', '2026-10-23'],
    }
    const manualRow = {
      ...ruleRow,
      action: 'SKIP_DUPLICATE',
      title: '棚卸し',
      pattern: { type: 'MANUAL', daysOfWeek: null, dayOfMonth: null },
      endDate: null,
      dueTime: null,
      priority: 'MEDIUM',
      estimateMinutes: null,
      subtasks: [],
      nextDates: [],
    }
    const preview = { ...PREVIEW, rulesCreated: 1, rulesSkipped: 1, rules: [ruleRow, manualRow] }
    const { requests } = installFakeApi({
      'GET /tasks/counts': () => EMPTY_COUNTS,
      'GET /areas': () => AREAS,
      'POST /plan-import?dryRun=true': () => ({ status: 200, body: preview }),
      'POST /plan-import?dryRun=false': () => ({ status: 200, body: preview }),
    })
    renderApp('/plan')
    const user = userEvent.setup()

    const rules = [
      { title: '週次報告', pattern: { type: 'WEEKLY', daysOfWeek: ['FRI', 'MON'] }, dueTime: '17:00' },
      { title: '棚卸し', pattern: { type: 'MANUAL' } },
    ]
    const text = PLAN_TEXT.replace('"subtasks": [] }\n  ]', `"subtasks": [] }\n  ],\n  "rules": ${JSON.stringify(rules)}`)
    await user.click(await screen.findByLabelText(/コードブロックの前後/))
    await user.paste(text)
    await user.click(screen.getByRole('button', { name: '内容を確認' }))

    const list = await screen.findByRole('list', { name: '登録する繰り返し' })
    const items = within(list).getAllByRole('listitem').filter((li) => li.parentElement === list)
    expect(items).toHaveLength(2)
    expect(items[0]).toHaveTextContent('登録週次報告')
    expect(items[0]).toHaveTextContent('毎週 月・金 17:00 ・ 10/14(水)〜11/30(月) ・ 目安 30m ・ 優先度 高')
    expect(items[0]).toHaveTextContent('次の予定：10/16(金)、10/19(月)、10/23(金)')
    expect(items[0]).toHaveTextContent('サブタスクのひな形 2件')
    // 手動のルールには期間も次の予定もない
    expect(items[1]).toHaveTextContent('飛ばす棚卸し')
    expect(items[1]).toHaveTextContent('手動 ・ 同じタイトルの繰り返しがあります')
    expect(items[1]).not.toHaveTextContent('次の予定')
    expect(requests.find((r) => r.path === '/plan-import?dryRun=true')?.body).toMatchObject({ rules })

    await user.click(screen.getByRole('button', { name: 'タスク1件・繰り返し1件を登録' }))
    expect(
      await screen.findByText('タスク1件・繰り返し1件を登録しました（同じタイトルの2件は飛ばしました）'),
    ).toBeInTheDocument()
    expect(requests.find((r) => r.path === '/plan-import?dryRun=false')?.body).toMatchObject({ rules })
  })

  test('繰り返しだけの JSON も読み、形の誤りは項目ごとに出す', () => {
    expect(readPlanText('{"rules":[{"title":"日報","pattern":{"type":"DAILY"}}]}')).toEqual({
      ok: true,
      plan: { areaName: null, tasks: [], rules: [{ title: '日報', pattern: { type: 'DAILY' } }] },
    })
    // バックアップを貼ったら、サブタスクが親として登録されないよう止めて、設定へ案内する
    const backup = { format: 'mytask-manager-backup', version: 3, tasks: [{ id: 1, title: 'a' }], rules: [], areas: [] }
    expect(readPlanText(JSON.stringify(backup))).toEqual({
      ok: false,
      errors: [expect.stringContaining('これは Orbit のバックアップファイルです')],
    })
    expect(readPlanText('{"tasks":[],"rules":[]}')).toEqual({
      ok: false,
      errors: ['tasks にも rules にも1件もありません'],
    })
    expect(readPlanText('{"rules":[{"title":"日報"},{"title":"週報","pattern":{"type":"WEEKLY","daysOfWeek":"FRI"}}]}')).toEqual({
      ok: false,
      errors: [
        expect.stringMatching(/^rules\[0\]\.pattern：pattern（繰り返しの決まり）がありません/),
        expect.stringMatching(/^rules\[1\]\.pattern\.daysOfWeek：/),
      ],
    })
  })

  test('プロンプトに今あるエリアを入れてコピーできる', async () => {
    installFakeApi({ 'GET /tasks/counts': () => EMPTY_COUNTS, 'GET /areas': () => AREAS })
    renderApp('/plan')
    const user = userEvent.setup()
    const writeText = vi.spyOn(navigator.clipboard, 'writeText')

    await screen.findByText('Project', { selector: 'span' })
    await user.click(screen.getByRole('button', { name: 'プロンプトをコピー' }))

    expect(writeText).toHaveBeenCalledWith(expect.stringContaining('使えるエリア: Project / Study'))
    expect(await screen.findByText('プロンプトをコピーしました。チャットAIに貼り付けてください')).toBeInTheDocument()
  })
})
