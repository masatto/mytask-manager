import * as areas from './areas.ts'
import * as backup from './backup.ts'
import { LocalApiError, unreadable } from './errors.ts'
import * as plans from './plans.ts'
import * as rules from './rules.ts'
import { initialDb, type BackupStore, type Db, type Persistence } from './store.ts'
import * as tasks from './tasks.ts'
import { longParam } from './tasks.ts'
import { nowIso, today } from './time.ts'

/**
 * iPad 版の「サーバー」。画面からの /api へのリクエストを、バックエンドと同じ形で受け答えする。
 *
 * - データはメモリに持ち、更新のたびに IndexedDB へ書き込んでから応答する（応答した変更は消えない）
 * - 更新は DB のコピーに対して行い、成功したときだけ入れ替える（途中で失敗しても半端な状態が残らない＝トランザクション）
 * - リクエストは1件ずつ順番に処理する
 * - 日付が変わったら（アプリを開いた日・開いたまま0時を過ぎた日）、繰り返しタスクの生成と自動バックアップを行う
 */

export type LocalResponse = { status: number; body: unknown; headers?: Record<string, string> }

export type SystemInfoSource = { version: string; buildTime: string | null }

type Context = { db: Db; backups: BackupStore; url: URL; body: string | null }

type Handler = (ctx: Context, params: string[]) => LocalResponse

const ok = (body: unknown): LocalResponse => ({ status: 200, body })
const created = (body: unknown): LocalResponse => ({ status: 201, body })
const noContent = (): LocalResponse => ({ status: 204, body: null })

/** JSON の本文（読めなければ 400） */
function json(ctx: Context): unknown {
  if (ctx.body === null || ctx.body.trim() === '') {
    throw unreadable()
  }
  try {
    return JSON.parse(ctx.body)
  } catch {
    throw unreadable()
  }
}

function id(value: string): number {
  if (!/^-?\d+$/.test(value)) {
    throw unreadable()
  }
  return Number(value)
}

function dryRun(ctx: Context): boolean {
  const value = ctx.url.searchParams.get('dryRun')
  if (value === null || value === '') {
    return false
  }
  if (value !== 'true' && value !== 'false') {
    throw unreadable()
  }
  return value === 'true'
}

type Route = { method: string; pattern: RegExp; handler: Handler; mutates: boolean }

function routes(system: SystemInfoSource): Route[] {
  const r = (method: string, path: string, handler: Handler): Route => ({
    method,
    // {x} を1つのパス要素にする
    pattern: new RegExp(`^${path.replace(/\{[^}]+\}/g, '([^/]+)')}$`),
    handler,
    mutates: method !== 'GET',
  })
  return [
    r('GET', '/health', () => ok({ status: 'ok' })),
    r('GET', '/system', () =>
      ok({
        version: system.version,
        buildTime: system.buildTime,
        dataDirectory: 'この端末のブラウザの中（IndexedDB）',
        backupDirectory: 'この端末のブラウザの中（IndexedDB）',
        logFile: null,
      }),
    ),

    // エリア（api-design 8章）
    r('GET', '/areas', (c) => ok(areas.listAreas(c.db))),
    r('POST', '/areas', (c) => created(areas.createArea(c.db, json(c)))),
    r('PUT', '/areas/order', (c) => ok(areas.reorderAreas(c.db, json(c)))),
    r('PUT', '/areas/{id}', (c, [a]) => ok(areas.updateArea(c.db, id(a), json(c)))),
    r('DELETE', '/areas/{id}', (c, [a]) => {
      areas.deleteArea(c.db, id(a), longParam(c.url.searchParams, 'moveTo'))
      return noContent()
    }),

    // タスク（api-design 3章）
    r('GET', '/tasks', (c) => ok(tasks.listTasks(c.db, c.url.searchParams))),
    r('GET', '/tasks/search', (c) => ok(tasks.searchTasks(c.db, c.url.searchParams))),
    r('GET', '/tasks/counts', (c) => ok(tasks.countTasks(c.db, c.url.searchParams))),
    r('PATCH', '/tasks/statuses', (c) => {
      tasks.restoreStatuses(c.db, json(c))
      return noContent()
    }),
    r('GET', '/tasks/{id}', (c, [t]) => ok(tasks.getTask(c.db, id(t)))),
    r('POST', '/tasks', (c) => created(tasks.createTask(c.db, json(c)))),
    r('PUT', '/tasks/{id}', (c, [t]) => ok(tasks.updateTask(c.db, id(t), json(c)))),
    r('PATCH', '/tasks/{id}/status', (c, [t]) => ok(tasks.changeTaskStatus(c.db, id(t), json(c)))),
    r('DELETE', '/tasks/{id}', (c, [t]) => {
      tasks.deleteTask(c.db, id(t))
      return noContent()
    }),

    // 繰り返しルール（api-design 4章）
    r('GET', '/rules', (c) => ok(rules.listRules(c.db, longParam(c.url.searchParams, 'area')))),
    r('POST', '/rules/preview', (c) => ok(rules.previewRule(json(c)))),
    r('GET', '/rules/{id}', (c, [x]) => ok(rules.getRule(c.db, id(x)))),
    r('POST', '/rules', (c) => created(rules.createRule(c.db, json(c)))),
    r('PUT', '/rules/{id}', (c, [x]) => ok(rules.updateRule(c.db, id(x), json(c)))),
    r('PATCH', '/rules/{id}/active', (c, [x]) => ok(rules.setRuleActive(c.db, id(x), json(c)))),
    r('POST', '/rules/{id}/tasks', (c, [x]) => created(rules.createTaskFromRule(c.db, id(x), json(c)))),
    r('DELETE', '/rules/{id}', (c, [x]) => {
      rules.deleteRule(c.db, id(x))
      return noContent()
    }),

    // 計画（api-design 9・11章）
    r('POST', '/plan-import', (c) => ok(plans.importPlan(c.db, json(c), dryRun(c)))),
    r('GET', '/plans', (c) => ok(plans.listPlans(c.db, longParam(c.url.searchParams, 'area')))),
    r('POST', '/plans/schedule-subtasks', (c) => ok(plans.scheduleSubtasks(c.db, json(c), dryRun(c)))),

    // バックアップ（api-design 6章）
    r('GET', '/backup', (c) => ({
      status: 200,
      body: backup.exportDocument(c.db),
      headers: { 'Content-Disposition': `attachment; filename="${backup.exportFileName()}"` },
    })),
    r('POST', '/backup/import', (c) => {
      if (c.body === null || c.body === '') {
        throw unreadable()
      }
      const summary = backup.importJson(c.db, c.body, dryRun(c))
      return dryRun(c) ? ok(summary) : noContent()
    }),
    r('GET', '/backup/auto', (c) => ok(backup.autoBackupStatus(c.backups))),
    r('PUT', '/backup/auto/mirror', () => {
      throw backup.setMirror()
    }),
    r('POST', '/backup/auto/run', (c) => ok(backup.runAutoBackupNow(c.db, c.backups))),
    r('POST', '/backup/auto/{name}/import', (c, [name]) => {
      const summary = backup.restoreAutoBackup(c.db, c.backups, decodeURIComponent(name), dryRun(c))
      return dryRun(c) ? ok(summary) : noContent()
    }),
  ]
}

export class LocalServer {
  private db: Db = initialDb(nowIso())
  private backups: BackupStore = { list: [], changed: false }
  private lastSeenDate: string | null = null
  private queue: Promise<unknown> = Promise.resolve()
  private readonly ready: Promise<void>
  private readonly routes: Route[]
  private readonly persistence: Persistence

  constructor(persistence: Persistence, system: SystemInfoSource) {
    this.persistence = persistence
    this.routes = routes(system)
    this.ready = this.enqueue(async () => {
      const loaded = await persistence.load()
      if (loaded.db) {
        this.db = loaded.db
      } else {
        // 初めて開いたときは、初期データをすぐに保存しておく
        this.db = initialDb(nowIso())
        await persistence.save(this.db, null)
      }
      this.backups = { list: loaded.backups, changed: false }
      await this.onDayChange()
    })
  }

  /** 1件ずつ順番に処理する */
  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const next = this.queue.then(task, task)
    this.queue = next.catch(() => undefined)
    return next
  }

  /** 日付が変わっていたら、繰り返しタスクを生成してから自動バックアップを取る（DayChangeWatcher と同じ順） */
  private async onDayChange() {
    const day = today()
    if (day === this.lastSeenDate) {
      return
    }
    const db = structuredClone(this.db)
    const backups: BackupStore = { list: this.backups.list, changed: false }
    const generated = rules.generateAll(db)
    backup.runAutoBackupIfNeeded(db, backups)
    if (generated > 0 || backups.changed) {
      await this.persistence.save(db, backups.changed ? backups.list : null)
      this.db = db
      this.backups = { list: backups.list, changed: false }
    }
    this.lastSeenDate = day
  }

  /** @param path /api より後ろ（クエリ付き） */
  async handle(method: string, path: string, body: string | null): Promise<LocalResponse> {
    await this.ready
    return this.enqueue(async () => {
      try {
        await this.onDayChange()
        return await this.dispatch(method.toUpperCase(), path, body)
      } catch (e) {
        if (e instanceof LocalApiError) {
          return { status: e.status, body: e.toBody() }
        }
        console.error('Unexpected error', e)
        return { status: 500, body: { code: 'INTERNAL_ERROR', message: '予期しないエラーが発生しました' } }
      }
    })
  }

  private async dispatch(method: string, path: string, body: string | null): Promise<LocalResponse> {
    const url = new URL(path, 'http://orbit.local')
    const pathname = url.pathname.replace(/\/+$/, '') || '/'
    let pathMatched = false
    for (const route of this.routes) {
      const m = route.pattern.exec(pathname)
      if (!m) {
        continue
      }
      pathMatched = true
      if (route.method !== method) {
        continue
      }
      if (!route.mutates) {
        return route.handler({ db: this.db, backups: this.backups, url, body }, m.slice(1))
      }
      const db = structuredClone(this.db)
      const backups: BackupStore = { list: this.backups.list, changed: false }
      const response = route.handler({ db, backups, url, body }, m.slice(1))
      await this.persistence.save(db, backups.changed ? backups.list : null)
      this.db = db
      this.backups = { list: backups.list, changed: false }
      return response
    }
    if (pathMatched) {
      return { status: 405, body: { code: 'METHOD_NOT_ALLOWED', message: 'このメソッドは使えません' } }
    }
    return { status: 404, body: { code: 'NOT_FOUND', message: '見つかりません' } }
  }
}
