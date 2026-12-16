import { LocalServer } from './server.ts'
import { memoryPersistence } from './store.ts'
import { plusDays, today } from './time.ts'

/**
 * iPad 版（LocalServer）が PC 版のバックエンドと同じ応答を返すかを確かめる（突き合わせテスト）。
 *
 * 同じリクエストの並びを、空のデータで起動したバックエンドと LocalServer の両方に送り、
 * ステータスと本文（日時は値が違うので伏せる）が一致することを確かめる。
 * バックエンドが必要なので、ORBIT_PARITY_URL（例：http://127.0.0.1:18080）を指定したときだけ実行する。
 *
 *   cd backend && ./mvnw spring-boot:run "-Dspring-boot.run.arguments=--server.port=18080 --mytask.data-dir=<空のフォルダー> ..."
 *   cd frontend && ORBIT_PARITY_URL=http://127.0.0.1:18080 TZ=Asia/Tokyo npx vitest run src/standalone/parity.test.ts
 */
const BACKEND = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env.ORBIT_PARITY_URL

type Step = [method: string, path: string, body?: unknown]

/** 日時（作成日時・完了日時など）は実行の瞬間で変わるので伏せる */
function normalize(value: unknown): unknown {
  return JSON.parse(
    JSON.stringify(value).replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})/g, '<datetime>'),
  )
}

/** fieldErrors は順序が決まっていない（Bean Validation）ので並べ替える */
function sortFieldErrors(body: unknown): unknown {
  if (body && typeof body === 'object' && Array.isArray((body as { fieldErrors?: unknown[] }).fieldErrors)) {
    const b = body as { fieldErrors: { field: string; message: string }[] }
    return {
      ...b,
      fieldErrors: [...b.fieldErrors].sort((x, y) => (x.field + x.message).localeCompare(y.field + y.message)),
    }
  }
  return body
}

function scenario(): Step[] {
  const d = today()
  const weekday = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'][new Date().getDay()]
  return [
    // ---- エリア
    ['GET', '/areas'],
    ['POST', '/areas', { name: '仕事', color: 'purple' }],
    ['POST', '/areas', { name: ' 仕事 ', color: 'blue' }],
    ['POST', '/areas', { name: 'x', color: 'red' }],
    ['POST', '/areas', { name: '', color: null }],
    ['POST', '/areas', { name: 'あ'.repeat(21), color: 'blue' }],
    ['PUT', '/areas/3', { name: '仕事2', color: 'teal' }],
    ['PUT', '/areas/99', { name: 'x', color: 'teal' }],
    ['PUT', '/areas/order', { ids: [3, 1, 2] }],
    ['PUT', '/areas/order', { ids: [1, 2] }],
    ['PUT', '/areas/order', { ids: [1, 1, 2] }],
    ['PUT', '/areas/order', { ids: [1, null, 2] }],
    ['PUT', '/areas/order', {}],
    ['GET', '/areas'],

    // ---- タスクの作成と入力チェック
    ['POST', '/tasks', { title: '  今日のタスク  ', dueDate: d, priority: 'HIGH', areaId: 1, estimateMinutes: 30 }],
    ['POST', '/tasks', { title: '期限切れ（時刻）', dueDate: d, dueTime: '00:00', memo: 'メモ https://example.com' }],
    ['POST', '/tasks', { title: '昨日', dueDate: plusDays(d, -1), priority: 'LOW', areaId: 2 }],
    ['POST', '/tasks', { title: 'これから', dueDate: plusDays(d, 3), dueTime: '09:30' }],
    ['POST', '/tasks', { title: 'いつか', memo: '   ', estimateMinutes: 45 }],
    ['POST', '/tasks', { title: '子1', parentId: 1, estimateMinutes: 10 }],
    ['POST', '/tasks', { title: '子2', parentId: 1, dueDate: plusDays(d, 2) }],
    ['POST', '/tasks', { title: '孫', parentId: 6 }],
    ['POST', '/tasks', { title: '親なし', parentId: 999 }],
    ['POST', '/tasks', { title: '時刻だけ', dueTime: '10:00' }],
    ['POST', '/tasks', { title: '目安が0', estimateMinutes: 0 }],
    ['POST', '/tasks', { title: '', memo: 'あ'.repeat(10001) }],
    ['POST', '/tasks', { title: 'あ'.repeat(201) }],
    ['POST', '/tasks', { title: 'エリアなし', areaId: 77 }],
    ['POST', '/tasks', { title: '優先度が不正', priority: 'URGENT' }],
    ['POST', '/tasks', { title: '日付が不正', dueDate: '2026-02-30' }],
    ['POST', '/tasks', { title: '子（いつか）', parentId: 5 }],

    // ---- 一覧・件数・検索・詳細
    ['GET', '/tasks?view=today'],
    ['GET', '/tasks?view=today&area=1'],
    ['GET', '/tasks?view=upcoming'],
    ['GET', '/tasks?view=no-due'],
    ['GET', '/tasks?view=done'],
    ['GET', '/tasks?view=done-today'],
    ['GET', '/tasks?view=bad'],
    // view なしの GET /tasks は、バックエンドが 500 を返す（必須パラメーターの不足を処理していない）ので比べない。iPad 版は 400
    ['GET', '/tasks/counts'],
    ['GET', '/tasks/counts?area=2'],
    ['GET', '/tasks/search?q=タスク'],
    ['GET', '/tasks/search?q=EXAMPLE'],
    ['GET', '/tasks/search?q=%20'],
    ['GET', '/tasks/1'],
    ['GET', '/tasks/6'],
    ['GET', '/tasks/999'],
    ['GET', '/tasks/abc'],

    // ---- ステータスと親子の連動
    ['PATCH', '/tasks/1/status', { status: 'DONE' }],
    ['PATCH', '/tasks/1/status', { status: 'DONE', completeSubtasks: true }],
    ['GET', '/tasks?view=done-today'],
    ['GET', '/tasks/counts'],
    ['PATCH', '/tasks/6/status', { status: 'TODO' }],
    ['GET', '/tasks/1'],
    [
      'PATCH',
      '/tasks/statuses',
      {
        changes: [
          { id: 6, status: 'DONE' },
          { id: 1, status: 'DONE' },
        ],
      },
    ],
    ['PATCH', '/tasks/statuses', { changes: [] }],
    ['PATCH', '/tasks/statuses', { changes: [{ id: 999, status: 'DONE' }] }],
    ['PATCH', '/tasks/statuses', { changes: [{ id: null, status: null }] }],
    ['PATCH', '/tasks/2/status', { status: 'IN_PROGRESS' }],
    ['PATCH', '/tasks/2/status', {}],
    ['GET', '/tasks?view=done&offset=0&limit=1'],
    ['GET', '/tasks?view=done&offset=0&limit=0'],

    // ---- 更新（全項目）とエリアの付け替え
    [
      'PUT',
      '/tasks/5',
      {
        title: 'いつか（更新）',
        memo: null,
        dueDate: null,
        dueTime: null,
        priority: 'HIGH',
        status: 'TODO',
        areaId: 2,
        estimateMinutes: null,
      },
    ],
    ['GET', '/tasks/12'],
    [
      'PUT',
      '/tasks/5',
      {
        title: 'いつか',
        memo: null,
        dueDate: null,
        dueTime: null,
        priority: 'HIGH',
        status: 'DONE',
        areaId: 2,
        estimateMinutes: null,
      },
    ],
    ['PUT', '/tasks/5', { title: '', priority: null, status: null }],
    ['PUT', '/tasks/999', { title: 'x', priority: 'LOW', status: 'TODO' }],

    // ---- 繰り返しルール
    [
      'POST',
      '/rules',
      {
        title: '毎日',
        priority: 'MEDIUM',
        pattern: { type: 'DAILY' },
        startDate: plusDays(d, -10),
        subtaskTemplates: [{ title: 'ひな形1', priority: 'HIGH', estimateMinutes: 5 }],
        estimateMinutes: 20,
        areaId: 1,
      },
    ],
    [
      'POST',
      '/rules',
      {
        title: '毎週',
        priority: 'LOW',
        dueTime: '08:15',
        pattern: { type: 'WEEKLY', daysOfWeek: ['SUN', weekday, 'MON'] },
        startDate: plusDays(d, -30),
      },
    ],
    [
      'POST',
      '/rules',
      {
        title: '月末',
        priority: 'HIGH',
        pattern: { type: 'MONTHLY', dayOfMonth: -1 },
        startDate: '2026-01-01',
        endDate: '2027-12-31',
      },
    ],
    [
      'POST',
      '/rules',
      {
        title: '31日',
        priority: 'HIGH',
        pattern: { type: 'MONTHLY', dayOfMonth: 31 },
        startDate: '2026-01-01',
        active: false,
      },
    ],
    [
      'POST',
      '/rules',
      { title: '手動', priority: 'MEDIUM', pattern: { type: 'MANUAL' }, startDate: d, memo: 'ひな形' },
    ],
    [
      'POST',
      '/rules',
      { title: '曜日なし', priority: 'LOW', pattern: { type: 'WEEKLY', daysOfWeek: [] }, startDate: d },
    ],
    [
      'POST',
      '/rules',
      { title: '日付なし', priority: 'LOW', pattern: { type: 'MONTHLY', dayOfMonth: 0 }, startDate: d },
    ],
    [
      'POST',
      '/rules',
      { title: '期間', priority: 'LOW', pattern: { type: 'DAILY' }, startDate: d, endDate: plusDays(d, -1) },
    ],
    ['POST', '/rules', { title: '', priority: null, pattern: null, startDate: null }],
    [
      'POST',
      '/rules',
      {
        title: 'ひな形不正',
        priority: 'LOW',
        pattern: { type: 'DAILY' },
        startDate: d,
        subtaskTemplates: [{ title: '', priority: null }],
      },
    ],
    ['GET', '/rules'],
    ['GET', '/rules?area=1'],
    ['GET', '/rules/2'],
    ['GET', '/rules/99'],
    ['PATCH', '/rules/4/active', { active: true }],
    ['PATCH', '/rules/1/active', { active: false }],
    ['PATCH', '/rules/1/active', {}],
    [
      'PUT',
      '/rules/2',
      {
        title: '毎週（更新）',
        priority: 'LOW',
        pattern: { type: 'WEEKLY', daysOfWeek: ['FRI'] },
        startDate: plusDays(d, -30),
      },
    ],
    ['POST', '/rules/5/tasks', { title: ' 手動で作成 ', dueDate: plusDays(d, 1), dueTime: '13:00' }],
    ['POST', '/rules/5/tasks', { dueTime: '13:00' }],
    ['POST', '/rules/preview', { pattern: { type: 'MONTHLY', dayOfMonth: 31 }, startDate: '2026-01-01' }],
    [
      'POST',
      '/rules/preview',
      { pattern: { type: 'WEEKLY', daysOfWeek: ['WED'] }, startDate: d, endDate: plusDays(d, 10) },
    ],
    ['GET', '/tasks?view=today'],
    ['DELETE', '/rules/3'],
    ['GET', '/tasks?view=today'],

    // ---- 計画の取り込みと進み具合
    [
      'POST',
      '/plan-import?dryRun=true',
      {
        areaId: 2,
        tasks: [
          {
            title: '学習 Step1: 準備',
            dueDate: plusDays(d, 5),
            estimateMinutes: 60,
            subtasks: [{ title: 'a', estimateMinutes: 30 }, { title: 'b', done: true }, { title: 'c' }],
          },
          {
            title: '学習 Step2: 本番',
            dueDate: plusDays(d, 9),
            subtasks: [
              { title: 'd', estimateMinutes: 90 },
              { title: 'e', estimateMinutes: 30 },
            ],
          },
        ],
      },
    ],
    [
      'POST',
      '/plan-import',
      {
        areaId: 2,
        tasks: [
          {
            title: '学習 Step1: 準備',
            dueDate: plusDays(d, 5),
            estimateMinutes: 60,
            subtasks: [{ title: 'a', estimateMinutes: 30 }, { title: 'b', done: true }, { title: 'c' }],
          },
          {
            title: '学習 Step2: 本番',
            dueDate: plusDays(d, 9),
            subtasks: [
              { title: 'd', estimateMinutes: 90 },
              { title: 'e', estimateMinutes: 30 },
            ],
          },
          { title: '学習 Step2: 本番' },
        ],
      },
    ],
    [
      'POST',
      '/plan-import',
      {
        scheduleSubtasks: false,
        tasks: [
          { title: '読書 第1回: 序章', dueDate: plusDays(d, -2), done: true, subtasks: [{ title: 'x' }] },
          {
            title: '読書 第2回：本編',
            dueDate: plusDays(d, -1),
            priority: 'high',
            subtasks: [{ title: 'y', dueDate: plusDays(d, -1) }, { title: 'z' }],
          },
          { title: '読書 第3回: まとめ', priority: 'low' },
        ],
      },
    ],
    [
      'POST',
      '/plan-import',
      {
        tasks: [
          {
            title: 'x',
            dueDate: '2026/01/01',
            dueTime: '25:00',
            priority: 'ASAP',
            subtasks: [{ title: 'y', dueTime: '10:00' }],
          },
        ],
      },
    ],
    ['POST', '/plan-import', { tasks: [] }],
    ['POST', '/plan-import', { areaId: 55, tasks: [{ title: 'x' }] }],
    // 繰り返しルールの取り込み（api-design 9.2）
    ['POST', '/plan-import', { tasks: [], rules: [] }],
    ['POST', '/plan-import', {}],
    [
      'POST',
      '/plan-import?dryRun=true',
      {
        areaId: 1,
        rules: [
          {
            title: '週次報告',
            memo: '  ',
            priority: 'high',
            dueTime: '17:00:30',
            pattern: { type: 'weekly', daysOfWeek: ['fri', 'MON', 'MON'] },
            estimateMinutes: 45,
            subtasks: [{ title: ' まとめる ', estimateMinutes: 30 }, { title: '送る', priority: 'low' }],
          },
          { title: '毎朝', pattern: { type: 'DAILY', daysOfWeek: ['MON'], dayOfMonth: 3 } },
          { title: '月末', pattern: { type: 'MONTHLY', dayOfMonth: -1 }, startDate: '2026-11-01', endDate: '2027-02-28' },
          { title: '15日', pattern: { type: 'MONTHLY', dayOfMonth: '15' } },
          { title: '終わった', pattern: { type: 'DAILY' }, startDate: '2020-01-01', endDate: '2020-01-31' },
          { title: '棚卸し', pattern: { type: 'MANUAL' } },
        ],
      },
    ],
    [
      'POST',
      '/plan-import',
      {
        areaId: 2,
        tasks: [{ title: '繰り返しと一緒のタスク' }],
        rules: [
          { title: '週次報告', pattern: { type: 'WEEKLY', daysOfWeek: ['FRI'] }, subtasks: [{ title: 'まとめる' }] },
          { title: '毎朝', pattern: { type: 'DAILY' } },
          { title: '毎朝', pattern: { type: 'DAILY' } },
        ],
      },
    ],
    ['GET', '/rules'],
    ['GET', '/tasks?view=today'],
    ['POST', '/plan-import?dryRun=true', { rules: [{ title: '週次報告', pattern: { type: 'DAILY' } }] }],
    [
      'POST',
      '/plan-import',
      {
        tasks: [{ title: '' }],
        rules: [
          { title: '', pattern: { type: 'DAILY' } },
          { title: 'パターンなし' },
          { title: '種類なし', pattern: { type: ' ' } },
          { title: '長い', memo: 'x'.repeat(10001), estimateMinutes: 0, pattern: { type: 'DAILY' } },
          { title: 'ひな形', pattern: { type: 'DAILY' }, subtasks: [{ title: '' }, { title: 'a', estimateMinutes: 10000 }] },
          { title: 'ひな形多い', pattern: { type: 'DAILY' }, subtasks: Array.from({ length: 21 }, () => ({ title: 'x' })) },
        ],
      },
    ],
    [
      'POST',
      '/plan-import',
      {
        rules: [
          { title: '種類', pattern: { type: 'YEARLY' } },
          { title: '曜日なし', pattern: { type: 'WEEKLY' } },
          { title: '曜日空', pattern: { type: 'WEEKLY', daysOfWeek: [] } },
          { title: '曜日誤り', pattern: { type: 'WEEKLY', daysOfWeek: ['MON', '月', 3] } },
          { title: '日付なし', pattern: { type: 'MONTHLY' } },
          { title: '日付0', pattern: { type: 'MONTHLY', dayOfMonth: 0 } },
          { title: '日付32', pattern: { type: 'MONTHLY', dayOfMonth: 32 } },
          {
            title: '色々',
            pattern: { type: 'DAILY' },
            startDate: '2026-11-01',
            endDate: '2026-10-01',
            dueTime: '9時',
            priority: 'URGENT',
            subtasks: [{ title: 'a', priority: '?' }],
          },
          { title: '開始日', pattern: { type: 'DAILY' }, startDate: '11/1', endDate: '2026-13-01' },
        ],
      },
    ],
    ['POST', '/plan-import', { areaId: 55, rules: [{ title: 'x', pattern: { type: 'DAILY' } }] }],
    // 既存の親タスクの更新（再計画。api-design 9.3）
    [
      'POST',
      '/plan-import',
      {
        areaId: 1,
        tasks: [
          {
            title: '再計画 Step1: 準備',
            memo: '元のメモ',
            dueDate: '2026-12-20',
            priority: 'HIGH',
            estimateMinutes: 120,
            subtasks: [
              { title: '読む', estimateMinutes: 60 },
              { title: '書く', estimateMinutes: 60 },
              { title: '書く', estimateMinutes: 30 },
            ],
          },
          { title: '再計画 Step2: 本番', dueDate: '2026-12-28', subtasks: [{ title: '話す' }] },
          { title: '再計画 Step3: 終わった', done: true, subtasks: [{ title: 'a' }] },
        ],
      },
    ],
    ['GET', '/tasks/search?q=再計画'],
    [
      'POST',
      '/plan-import?dryRun=true',
      {
        updateExisting: true,
        tasks: [
          {
            title: '再計画 Step1: 準備',
            dueDate: '2027-01-05',
            dueTime: '09:30',
            estimateMinutes: 200,
            subtasks: [
              { title: '書く', estimateMinutes: 90, priority: 'low' },
              { title: '聞く', estimateMinutes: 50, done: true },
              { title: '書く', estimateMinutes: 10 },
              { title: '読む', memo: '新しいメモ' },
            ],
          },
          { title: '再計画 Step3: 終わった', dueDate: '2027-01-10' },
          { title: '再計画 Step1: 準備' },
          { title: '再計画 Step4: 追加', dueDate: '2027-01-15', subtasks: [{ title: 'まとめる', estimateMinutes: 30 }] },
        ],
      },
    ],
    [
      'POST',
      '/plan-import',
      {
        updateExisting: true,
        scheduleSubtasks: false,
        tasks: [
          {
            title: '再計画 Step1: 準備',
            dueDate: '2027-01-05',
            dueTime: '09:30',
            estimateMinutes: 200,
            subtasks: [
              { title: '書く', estimateMinutes: 90, priority: 'low' },
              { title: '聞く', estimateMinutes: 50, done: true },
              { title: '書く', estimateMinutes: 10 },
            ],
          },
          { title: '再計画 Step2: 本番', done: true, subtasks: [{ title: '新しい作業' }] },
        ],
      },
    ],
    ['GET', '/tasks/search?q=再計画'],
    ['GET', '/plans'],
    ['POST', '/plan-import', { updateExisting: true, tasks: [{ title: '再計画 Step1: 準備', priority: 'MEDIUM' }] }],
    ['GET', '/tasks/search?q=再計画'],
    ['POST', '/plan-import', { updateExisting: 'yes', tasks: [{ title: 'x' }] }],
    ['POST', '/plan-import', { rules: 'x' }],
    ['POST', '/plan-import', { rules: [{ title: 'x', pattern: 'DAILY' }] }],
    ['GET', '/rules'],
    ['GET', '/plans'],
    ['GET', '/plans?area=2'],
    ['POST', '/plans/schedule-subtasks?dryRun=true', { name: '読書' }],
    ['POST', '/plans/schedule-subtasks', { name: '読書' }],
    ['POST', '/plans/schedule-subtasks', { name: 'ない計画' }],
    ['POST', '/plans/schedule-subtasks', { name: ' ' }],
    ['GET', '/plans'],
    ['GET', '/tasks?view=today'],
    ['GET', '/tasks?view=upcoming'],
    ['GET', '/tasks/counts'],

    // ---- エリアの削除
    ['DELETE', '/areas/2?moveTo=2'],
    ['DELETE', '/areas/2?moveTo=3'],
    ['DELETE', '/areas/1'],
    ['GET', '/areas'],
    ['GET', '/tasks?view=today'],
    ['GET', '/rules'],

    // ---- 削除
    ['DELETE', '/tasks/1'],
    ['GET', '/tasks/6'],
    ['DELETE', '/tasks/1'],

    // ---- バックアップ
    ['POST', '/backup/import?dryRun=true', { format: 'x', version: 3, tasks: [], rules: [] }],
    ['POST', '/backup/import?dryRun=true', { format: 'mytask-manager-backup', version: 3, tasks: [], rules: [] }],
    [
      'POST',
      '/backup/import?dryRun=true',
      {
        format: 'mytask-manager-backup',
        version: 1,
        tasks: [
          {
            id: 1,
            title: 't',
            priority: 'LOW',
            status: 'DONE',
            createdAt: '2026-01-01T00:00:00+09:00',
            updatedAt: '2026-01-01T00:00:00+09:00',
          },
        ],
        rules: [],
      },
    ],
    [
      'POST',
      '/backup/import?dryRun=true',
      {
        format: 'mytask-manager-backup',
        version: 2,
        areas: [],
        tasks: [
          {
            id: 1,
            title: 't',
            priority: 'LOW',
            status: 'TODO',
            parentId: 5,
            createdAt: '2026-01-01T00:00:00+09:00',
            updatedAt: '2026-01-01T00:00:00+09:00',
          },
        ],
        rules: [],
      },
    ],
    [
      'POST',
      '/backup/import?dryRun=true',
      {
        format: 'mytask-manager-backup',
        version: 3,
        areas: [],
        tasks: [{ id: 1, title: 't', priority: 'NOPE', status: 'TODO' }],
        rules: [],
      },
    ],
    [
      'POST',
      '/backup/import',
      {
        format: 'mytask-manager-backup',
        version: 3,
        areas: [
          {
            id: 7,
            name: '取り込み',
            color: 'pink',
            createdAt: '2026-01-01T00:00:00+09:00',
            updatedAt: '2026-01-01T00:00:00+09:00',
          },
        ],
        rules: [
          {
            id: 4,
            title: '平日',
            priority: 'MEDIUM',
            pattern: { type: 'WEEKLY', daysOfWeek: ['MON', 'TUE', 'WED', 'THU', 'FRI'] },
            startDate: '2026-01-01',
            active: true,
            lastGeneratedDate: null,
            subtaskTemplates: [],
            areaId: 7,
            createdAt: '2026-01-01T00:00:00+09:00',
            updatedAt: '2026-01-01T00:00:00+09:00',
          },
        ],
        tasks: [
          {
            id: 10,
            title: '親',
            priority: 'HIGH',
            status: 'IN_PROGRESS',
            dueDate: d,
            areaId: 7,
            createdAt: '2026-01-01T00:00:00+09:00',
            updatedAt: '2026-01-01T00:00:00+09:00',
          },
          {
            id: 11,
            title: '子',
            priority: 'LOW',
            status: 'DONE',
            completedAt: '2026-01-02T00:00:00+09:00',
            parentId: 10,
            areaId: null,
            createdAt: '2026-01-01T00:00:00+09:00',
            updatedAt: '2026-01-01T00:00:00+09:00',
          },
        ],
      },
    ],
    ['GET', '/areas'],
    ['GET', '/rules'],
    ['GET', '/tasks?view=today'],
    ['POST', '/tasks', { title: '取り込み後の新しいタスク', areaId: 7 }],
    ['GET', '/tasks/12'],
    ['GET', '/backup'],
    ['GET', '/nothing'],
  ]
}

async function callBackend(method: string, path: string, body: unknown) {
  const response = await fetch(`${BACKEND}/api${path}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  return { status: response.status, body: text ? JSON.parse(text) : null }
}

describe.skipIf(!BACKEND)('iPad 版とバックエンドの突き合わせ', () => {
  test('同じリクエストに同じ応答を返す', async () => {
    const local = new LocalServer(memoryPersistence(), { version: 'test', buildTime: null })
    const mismatches: string[] = []
    for (const [method, path, body] of scenario()) {
      const expected = await callBackend(method, path, body)
      const actual = await local.handle(method, path, body === undefined ? null : JSON.stringify(body))
      const e = normalize(sortFieldErrors(expected.body))
      const a = normalize(sortFieldErrors(actual.status === 204 ? null : actual.body))
      if (expected.status !== actual.status || JSON.stringify(e) !== JSON.stringify(a)) {
        mismatches.push(
          `${method} ${path}\n  backend: ${expected.status} ${JSON.stringify(e)}\n  local:   ${actual.status} ${JSON.stringify(a)}`,
        )
      }
    }
    expect(mismatches.join('\n\n')).toBe('')
  }, 60_000)
})
