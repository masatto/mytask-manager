import type { Priority, TaskStatus, PatternType, Weekday } from '../api/types.ts'

/**
 * iPad 版のデータ。バックエンドの DB（db-design）と同じ項目を、1つのオブジェクトとして IndexedDB に保存する。
 * 件数は多くても数千件なので、全体をメモリに持ち、更新のたびに丸ごと書き込む。
 */

export type TaskRow = {
  id: number
  title: string
  memo: string | null
  dueDate: string | null
  dueTime: string | null
  priority: Priority
  status: TaskStatus
  completedAt: string | null
  parentId: number | null
  recurrenceRuleId: number | null
  occurrenceDate: string | null
  areaId: number | null
  estimateMinutes: number | null
  createdAt: string
  updatedAt: string
}

export type TemplateRow = { title: string; priority: Priority; estimateMinutes: number | null }

export type RuleRow = {
  id: number
  title: string
  memo: string | null
  priority: Priority
  dueTime: string | null
  patternType: PatternType
  /** WEEKLY のときだけ。月曜始まりの順 */
  daysOfWeek: Weekday[] | null
  /** MONTHLY のときだけ。1〜31、または -1（末日） */
  dayOfMonth: number | null
  startDate: string
  endDate: string | null
  active: boolean
  lastGeneratedDate: string | null
  areaId: number | null
  estimateMinutes: number | null
  subtaskTemplates: TemplateRow[]
  createdAt: string
  updatedAt: string
}

export type AreaRow = {
  id: number
  name: string
  color: string
  position: number
  createdAt: string
  updatedAt: string
}

export type AutoBackupRow = {
  /** orbit-auto-YYYYMMDD.json */
  name: string
  json: string
  createdAt: string
}

export type Db = {
  tasks: TaskRow[]
  rules: RuleRow[]
  areas: AreaRow[]
  /** 次に振る ID（IDENTITY 列と同じく、削除しても戻さない） */
  nextId: { task: number; rule: number; area: number }
}

/** 自動バックアップ（新しい順）。大きいので DB 本体とは別に保存し、変わったときだけ書き込む */
export type BackupStore = { list: AutoBackupRow[]; changed: boolean }

/** 初めて開いたときのデータ。PC 版の DB の作成時（V2__areas.sql）と同じく、エリア Project・Internal を用意する */
export function initialDb(now: string): Db {
  return {
    tasks: [],
    rules: [],
    areas: [
      { id: 1, name: 'Project', color: 'blue', position: 0, createdAt: now, updatedAt: now },
      { id: 2, name: 'Internal', color: 'green', position: 1, createdAt: now, updatedAt: now },
    ],
    nextId: { task: 1, rule: 1, area: 3 },
  }
}

// ---- IndexedDB への保存 ---------------------------------------------------------

const DB_NAME = 'orbit'
const STORE = 'state'
const KEY = 'db'
const BACKUPS_KEY = 'autoBackups'

export type Persistence = {
  load(): Promise<{ db: Db | null; backups: AutoBackupRow[] }>
  /** backups を渡したときだけ自動バックアップも書き込む（1つのトランザクションで） */
  save(db: Db, backups: AutoBackupRow[] | null): Promise<void>
}

function openIdb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1)
    request.onupgradeneeded = () => request.result.createObjectStore(STORE)
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

/** ブラウザの IndexedDB に保存する（iPad 版の本番用） */
export function indexedDbPersistence(): Persistence {
  let opened: Promise<IDBDatabase> | null = null
  const idb = () => (opened ??= openIdb())
  return {
    async load() {
      const db = await idb()
      return new Promise((resolve, reject) => {
        const store = db.transaction(STORE, 'readonly').objectStore(STORE)
        const dbRequest = store.get(KEY)
        const backupsRequest = store.get(BACKUPS_KEY)
        backupsRequest.onsuccess = () =>
          resolve({
            db: (dbRequest.result as Db | undefined) ?? null,
            backups: (backupsRequest.result as AutoBackupRow[] | undefined) ?? [],
          })
        backupsRequest.onerror = () => reject(backupsRequest.error)
        dbRequest.onerror = () => reject(dbRequest.error)
      })
    },
    async save(state, backups) {
      const db = await idb()
      return new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, 'readwrite')
        tx.objectStore(STORE).put(state, KEY)
        if (backups) {
          tx.objectStore(STORE).put(backups, BACKUPS_KEY)
        }
        tx.oncomplete = () => resolve()
        tx.onerror = () => reject(tx.error)
        tx.onabort = () => reject(tx.error)
      })
    },
  }
}

/** メモリだけに持つ（テスト用） */
export function memoryPersistence(
  initial: Db | null = null,
): Persistence & { saved: Db | null; savedBackups: AutoBackupRow[] } {
  const p = {
    saved: initial,
    savedBackups: [] as AutoBackupRow[],
    async load() {
      return { db: p.saved ? structuredClone(p.saved) : null, backups: structuredClone(p.savedBackups) }
    },
    async save(state: Db, backups: AutoBackupRow[] | null) {
      p.saved = structuredClone(state)
      if (backups) {
        p.savedBackups = structuredClone(backups)
      }
    },
  }
  return p
}
