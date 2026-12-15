import { installLocalApi } from './install.ts'
import { LocalServer } from './server.ts'
import { memoryPersistence } from './store.ts'
import { setClock } from './time.ts'

/** iPad 版の「サーバー」（データの保存・トランザクション・日付の変わり目） */

const SYSTEM = { version: 'test', buildTime: null }
const TOKYO_NOON = (date: string) => new Date(`${date}T12:00:00+09:00`).getTime()

async function call(server: LocalServer, method: string, path: string, body?: unknown) {
  return server.handle(method, path, body === undefined ? null : JSON.stringify(body))
}

describe('LocalServer', () => {
  afterEach(() => setClock(null))

  test('初めて開くと、PC 版と同じく Project・Internal のエリアがある', async () => {
    const server = new LocalServer(memoryPersistence(), SYSTEM)
    const res = await call(server, 'GET', '/areas')
    expect(res.body).toEqual({
      items: [
        { id: 1, name: 'Project', color: 'blue', taskCount: 0, ruleCount: 0 },
        { id: 2, name: 'Internal', color: 'green', taskCount: 0, ruleCount: 0 },
      ],
    })
  })

  test('更新は保存してから応答し、開き直しても残る', async () => {
    const persistence = memoryPersistence()
    const first = new LocalServer(persistence, SYSTEM)
    const created = await call(first, 'POST', '/tasks', { title: '牛乳を買う' })
    expect(created.status).toBe(201)
    expect(persistence.saved?.tasks.map((t) => t.title)).toEqual(['牛乳を買う'])

    const reopened = new LocalServer(persistence, SYSTEM)
    const list = await call(reopened, 'GET', '/tasks?view=no-due')
    expect((list.body as { items: { task: { title: string } }[] }).items.map((i) => i.task.title)).toEqual([
      '牛乳を買う',
    ])
    // ID は続きから振る
    expect(((await call(reopened, 'POST', '/tasks', { title: '次' })).body as { id: number }).id).toBe(2)
  })

  test('失敗した更新は何も変えない（途中まで反映しない）', async () => {
    const persistence = memoryPersistence()
    const server = new LocalServer(persistence, SYSTEM)
    await call(server, 'POST', '/tasks', { title: '親' })
    await call(server, 'POST', '/tasks', { title: '子', parentId: 1 })
    const before = structuredClone(persistence.saved)

    // 未完了のサブタスクが残る親を、ステータスとタイトルを同時に変えて完了にしようとする → 409
    const res = await call(server, 'PUT', '/tasks/1', {
      title: '変えたタイトル',
      priority: 'LOW',
      status: 'DONE',
      areaId: null,
      memo: null,
      dueDate: null,
      dueTime: null,
      estimateMinutes: null,
    })
    expect(res.status).toBe(409)
    expect(persistence.saved).toEqual(before)
    expect(((await call(server, 'GET', '/tasks/1')).body as { title: string }).title).toBe('親')
  })

  test('日付が変わると、繰り返しタスクを生成してから自動バックアップを取る', async () => {
    setClock(() => TOKYO_NOON('2026-12-14'))
    const persistence = memoryPersistence()
    const server = new LocalServer(persistence, SYSTEM)
    await call(server, 'POST', '/rules', {
      title: '日報',
      priority: 'MEDIUM',
      pattern: { type: 'DAILY' },
      startDate: '2026-12-01',
    })
    expect(persistence.savedBackups.map((b) => b.name)).toEqual(['orbit-auto-20261214.json'])

    // 開いたまま翌日になった
    setClock(() => TOKYO_NOON('2026-12-15'))
    const today = await call(server, 'GET', '/tasks?view=today')
    const items = (today.body as { items: { task: { title: string; dueDate: string } }[] }).items
    expect(items.map((i) => [i.task.title, i.task.dueDate])).toEqual([
      ['日報', '2026-12-14'],
      ['日報', '2026-12-15'],
    ])
    expect(persistence.savedBackups.map((b) => b.name)).toEqual([
      'orbit-auto-20261215.json',
      'orbit-auto-20261214.json',
    ])
    // 翌日のバックアップには、その日に生成したタスクも入る
    expect(JSON.parse(persistence.savedBackups[0].json).tasks).toHaveLength(2)
  })

  test('自動バックアップは14日分だけ残し、そこから復元できる', async () => {
    const persistence = memoryPersistence()
    let day = 1
    setClock(() => TOKYO_NOON(`2026-11-${String(day).padStart(2, '0')}`))
    const server = new LocalServer(persistence, SYSTEM)
    for (day = 1; day <= 20; day++) {
      await call(server, 'POST', '/tasks', { title: `11/${day} のタスク` })
    }
    day = 20
    const status = (await call(server, 'GET', '/backup/auto')).body as { files: { name: string }[]; keep: number }
    expect(status.keep).toBe(14)
    expect(status.files).toHaveLength(14)
    expect(status.files[0].name).toBe('orbit-auto-20261120.json')

    // 11/10 の朝のバックアップ（その日のタスクを追加する前）に戻す
    const name = 'orbit-auto-20261110.json'
    const dry = await call(server, 'POST', `/backup/auto/${name}/import?dryRun=true`)
    expect(dry.body).toEqual({ current: { tasks: 20, rules: 0 }, incoming: { tasks: 9, rules: 0 } })
    expect((await call(server, 'POST', `/backup/auto/${name}/import`)).status).toBe(204)
    expect(persistence.saved?.tasks).toHaveLength(9)
  })

  test('コピー先（フォルダー）は iPad 版では設定できない', async () => {
    const server = new LocalServer(memoryPersistence(), SYSTEM)
    const res = await call(server, 'PUT', '/backup/auto/mirror', { mirrorDirectory: 'C:\\x' })
    expect(res.status).toBe(400)
  })
})

describe('installLocalApi', () => {
  const originalFetch = globalThis.fetch
  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  test('/api へのリクエストだけを端末の中で処理する', async () => {
    const network = vi.fn(async () => new Response('network'))
    globalThis.fetch = network
    installLocalApi(memoryPersistence(), SYSTEM)

    const created = await fetch('/api/tasks', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'A' }),
    })
    expect(created.status).toBe(201)
    expect(await created.json()).toMatchObject({ id: 1, title: 'A' })

    const exported = await fetch('/api/backup')
    expect(exported.headers.get('Content-Disposition')).toMatch(/^attachment; filename="orbit-\d{8}-\d{4}\.json"$/)

    const deleted = await fetch('/api/tasks/1', { method: 'DELETE' })
    expect(deleted.status).toBe(204)

    expect(network).not.toHaveBeenCalled()
    expect(await (await fetch('/other')).text()).toBe('network')
  })
})
