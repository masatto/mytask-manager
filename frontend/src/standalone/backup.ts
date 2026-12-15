import { AREA_COLORS, MAX_AREAS } from '../api/areas.ts'
import type { AutoBackupStatus, ImportSummary } from '../api/backup.ts'
import { PRIORITIES, STATUSES, type PatternType, type Weekday } from '../api/types.ts'
import { LocalApiError, notFound, validation } from './errors.ts'
import { generateAll } from './rules.ts'
import type { AreaRow, BackupStore, Db, RuleRow, TaskRow, TemplateRow } from './store.ts'
import { nowIso, nowMillis, parseDate, parseTime, today } from './time.ts'

/**
 * JSON バックアップ（バックエンドの BackupService・BackupValidator・AutoBackupService。api-design 6章）。
 * ファイルの形式は PC 版と同じなので、PC 版で書き出したファイルを iPad に取り込める（逆も同じ）。
 */

const FORMAT = 'mytask-manager-backup'
const VERSION = 3
/** 自動バックアップを残す日数 */
export const KEEP = 14
const AUTO_NAME = /^(orbit|mytask-manager)-auto-\d{8}\.json$/

// ---- エクスポート -----------------------------------------------------------------

export function exportDocument(db: Db) {
  return {
    format: FORMAT,
    version: VERSION,
    exportedAt: nowIso(),
    tasks: [...db.tasks]
      .sort((a, b) => a.id - b.id)
      .map((t) => ({
        id: t.id,
        title: t.title,
        memo: t.memo,
        dueDate: t.dueDate,
        dueTime: t.dueTime,
        priority: t.priority,
        status: t.status,
        completedAt: t.completedAt,
        parentId: t.parentId,
        recurrenceRuleId: t.recurrenceRuleId,
        occurrenceDate: t.occurrenceDate,
        areaId: t.areaId,
        estimateMinutes: t.estimateMinutes,
        createdAt: t.createdAt,
        updatedAt: t.updatedAt,
      })),
    rules: [...db.rules]
      .sort((a, b) => a.id - b.id)
      .map((r) => ({
        id: r.id,
        title: r.title,
        memo: r.memo,
        priority: r.priority,
        dueTime: r.dueTime,
        pattern: { type: r.patternType, daysOfWeek: r.daysOfWeek, dayOfMonth: r.dayOfMonth },
        startDate: r.startDate,
        endDate: r.endDate,
        active: r.active,
        lastGeneratedDate: r.lastGeneratedDate,
        subtaskTemplates: r.subtaskTemplates.map((t) => ({ ...t })),
        areaId: r.areaId,
        estimateMinutes: r.estimateMinutes,
        createdAt: r.createdAt,
        updatedAt: r.updatedAt,
      })),
    areas: [...db.areas]
      .sort((a, b) => a.position - b.position || a.id - b.id)
      .map((a) => ({ id: a.id, name: a.name, color: a.color, createdAt: a.createdAt, updatedAt: a.updatedAt })),
  }
}

/** ファイル名に使う日時（orbit-YYYYMMDD-HHmm.json） */
export function exportFileName(): string {
  const d = new Date(nowMillis())
  const p = (n: number) => String(n).padStart(2, '0')
  return `orbit-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}.json`
}

// ---- インポート -------------------------------------------------------------------

function invalid(message: string) {
  return new LocalApiError(400, 'INVALID_BACKUP', `バックアップファイルが不正です：${message}`)
}

/** JSON の型が合わない（Jackson で読めない）とき */
class Unreadable extends Error {}

type Obj = Record<string, unknown>

function obj(value: unknown): Obj | null {
  if (value === undefined || value === null) {
    return null
  }
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new Unreadable()
  }
  return value as Obj
}

function str(o: Obj, key: string): string | null {
  const v = o[key]
  if (v === undefined || v === null) {
    return null
  }
  if (typeof v === 'string') {
    return v
  }
  if (typeof v === 'number' || typeof v === 'boolean') {
    return String(v)
  }
  throw new Unreadable()
}

function int(o: Obj, key: string): number | null {
  const v = o[key]
  if (v === undefined || v === null) {
    return null
  }
  if (typeof v === 'number' && Number.isInteger(v)) {
    return v
  }
  if (typeof v === 'string' && /^-?\d+$/.test(v)) {
    return Number(v)
  }
  throw new Unreadable()
}

function bool(o: Obj, key: string): boolean | null {
  const v = o[key]
  if (v === undefined || v === null) {
    return null
  }
  if (typeof v === 'boolean') {
    return v
  }
  throw new Unreadable()
}

function oneOf<T extends string>(o: Obj, key: string, values: readonly T[]): T | null {
  const v = str(o, key)
  if (v === null) {
    return null
  }
  if (!(values as readonly string[]).includes(v)) {
    throw new Unreadable()
  }
  return v as T
}

function date(o: Obj, key: string): string | null {
  const v = str(o, key)
  if (v === null) {
    return null
  }
  const parsed = parseDate(v)
  if (parsed === null) {
    throw new Unreadable()
  }
  return parsed
}

function time(o: Obj, key: string): string | null {
  const v = str(o, key)
  if (v === null) {
    return null
  }
  const parsed = parseTime(v)
  if (parsed === null) {
    throw new Unreadable()
  }
  return parsed
}

/** オフセット付きの日時。正規化してミリ秒まで持つ */
function dateTime(o: Obj, key: string): string | null {
  const v = str(o, key)
  if (v === null) {
    return null
  }
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(v) || Number.isNaN(Date.parse(v))) {
    throw new Unreadable()
  }
  return v
}

function list(o: Obj, key: string): unknown[] | null {
  const v = o[key]
  if (v === undefined || v === null) {
    return null
  }
  if (!Array.isArray(v)) {
    throw new Unreadable()
  }
  return v
}

const PATTERN_TYPES: readonly PatternType[] = ['DAILY', 'WEEKLY', 'MONTHLY', 'MANUAL']
const WEEKDAYS: readonly Weekday[] = ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN']

type Doc = {
  format: string | null
  version: number | null
  tasks: TaskRow[] | null
  rules: RuleRow[] | null
  areas: (Omit<AreaRow, 'position'> | null)[] | null
}

/** Jackson で BackupDocument に読み込むのと同じ型変換。読めなければ null ではなく例外 */
function readDocument(json: string): Doc {
  let root: unknown
  try {
    root = JSON.parse(json)
  } catch {
    throw invalid('JSON として読み込めません')
  }
  try {
    const o = obj(root)
    if (o === null) {
      throw invalid('ファイルが空です')
    }
    const tasks = list(o, 'tasks')?.map((item): TaskRow => {
      const t = obj(item) ?? {}
      return {
        id: int(t, 'id')!,
        title: str(t, 'title')!,
        memo: str(t, 'memo'),
        dueDate: date(t, 'dueDate'),
        dueTime: time(t, 'dueTime'),
        priority: oneOf(t, 'priority', PRIORITIES)!,
        status: oneOf(t, 'status', STATUSES)!,
        completedAt: dateTime(t, 'completedAt'),
        parentId: int(t, 'parentId'),
        recurrenceRuleId: int(t, 'recurrenceRuleId'),
        occurrenceDate: date(t, 'occurrenceDate'),
        areaId: int(t, 'areaId'),
        estimateMinutes: int(t, 'estimateMinutes'),
        createdAt: dateTime(t, 'createdAt')!,
        updatedAt: dateTime(t, 'updatedAt')!,
      }
    })
    const rules = list(o, 'rules')?.map((item): RuleRow => {
      const r = obj(item) ?? {}
      const pattern = obj(r.pattern)
      const days = pattern ? list(pattern, 'daysOfWeek') : null
      if (days && days.some((d) => typeof d !== 'string' || !(WEEKDAYS as readonly string[]).includes(d))) {
        throw new Unreadable()
      }
      const templates = list(r, 'subtaskTemplates')?.map((tt): TemplateRow => {
        const t = obj(tt)
        return t === null
          ? (null as unknown as TemplateRow)
          : {
              title: str(t, 'title')!,
              priority: oneOf(t, 'priority', PRIORITIES)!,
              estimateMinutes: int(t, 'estimateMinutes'),
            }
      })
      return {
        id: int(r, 'id')!,
        title: str(r, 'title')!,
        memo: str(r, 'memo'),
        priority: oneOf(r, 'priority', PRIORITIES)!,
        dueTime: time(r, 'dueTime'),
        patternType: pattern ? oneOf(pattern, 'type', PATTERN_TYPES)! : (null as unknown as PatternType),
        daysOfWeek: days ? WEEKDAYS.filter((w) => days.includes(w)) : null,
        dayOfMonth: pattern ? int(pattern, 'dayOfMonth') : null,
        startDate: date(r, 'startDate')!,
        endDate: date(r, 'endDate'),
        active: bool(r, 'active')!,
        lastGeneratedDate: date(r, 'lastGeneratedDate'),
        areaId: int(r, 'areaId'),
        estimateMinutes: int(r, 'estimateMinutes'),
        subtaskTemplates: templates ?? (null as unknown as TemplateRow[]),
        createdAt: dateTime(r, 'createdAt')!,
        updatedAt: dateTime(r, 'updatedAt')!,
        // pattern がないことを検証で見分けるための印
        ...(pattern === null ? { _noPattern: true } : {}),
      }
    })
    const areas = list(o, 'areas')?.map((item) => {
      const a = obj(item)
      return a === null
        ? null
        : {
            id: int(a, 'id')!,
            name: str(a, 'name')!,
            color: oneOf(a, 'color', AREA_COLORS)!,
            createdAt: dateTime(a, 'createdAt')!,
            updatedAt: dateTime(a, 'updatedAt')!,
          }
    })
    return {
      format: str(o, 'format'),
      version: int(o, 'version'),
      tasks: tasks ?? null,
      rules: rules ?? null,
      areas: areas ?? null,
    }
  } catch (e) {
    if (e instanceof Unreadable) {
      throw invalid('JSON として読み込めません')
    }
    throw e
  }
}

const isBlank = (v: string | null | undefined) => v === null || v === undefined || v.trim() === ''

/** 形式バージョン 2 以降はエリアを持つ。1 ならエリアは今のまま残し、取り込むタスクとルールは未分類にする */
function hasAreas(doc: Doc): boolean {
  return doc.version! >= 2
}

/** 形式・必須項目・ID の重複・参照先の有無（BackupValidator） */
function validateDocument(doc: Doc) {
  if (doc.format !== FORMAT || doc.version === null || doc.version < 1 || doc.version > VERSION) {
    throw invalid(`Orbit のバックアップファイル（形式バージョン 1〜${VERSION}）ではありません`)
  }
  if (doc.tasks === null || doc.rules === null) {
    throw invalid('tasks または rules がありません')
  }
  let areaIds = new Set<number>()
  if (hasAreas(doc)) {
    if (doc.areas === null) {
      throw invalid('areas がありません')
    }
    if (doc.areas.length > MAX_AREAS) {
      throw invalid(`エリアが多すぎます（${MAX_AREAS}個まで）`)
    }
    for (const a of doc.areas) {
      if (
        a === null ||
        a.id === null ||
        isBlank(a.name) ||
        a.name.trim().length > 20 ||
        a.color === null ||
        a.createdAt === null ||
        a.updatedAt === null
      ) {
        throw invalid(`エリアに必須の項目がありません（id=${a === null ? null : a.id}）`)
      }
    }
    areaIds = uniqueIds(
      doc.areas.map((a) => a!.id),
      'エリア',
    )
  }
  for (const t of doc.tasks) {
    if (
      t.id === null ||
      isBlank(t.title) ||
      t.priority === null ||
      t.status === null ||
      t.createdAt === null ||
      t.updatedAt === null
    ) {
      throw invalid(`タスクに必須の項目がありません（id=${t.id}）`)
    }
  }
  for (const r of doc.rules) {
    if (
      r.id === null ||
      isBlank(r.title) ||
      r.priority === null ||
      '_noPattern' in r ||
      r.patternType === null ||
      r.startDate === null ||
      r.active === null ||
      r.createdAt === null ||
      r.updatedAt === null
    ) {
      throw invalid(`ルールに必須の項目がありません（id=${r.id}）`)
    }
    if (
      r.subtaskTemplates !== null &&
      r.subtaskTemplates.some((tt) => tt === null || isBlank(tt.title) || tt.priority === null)
    ) {
      throw invalid(`ルールのサブタスクのひな形に不正な項目があります（id=${r.id}）`)
    }
  }
  const tasksById = new Map(doc.tasks.map((t) => [t.id, t]))
  uniqueIds(
    doc.tasks.map((t) => t.id),
    'タスク',
  )
  const ruleIds = uniqueIds(
    doc.rules.map((r) => r.id),
    'ルール',
  )
  for (const r of doc.rules) {
    if (hasAreas(doc) && r.areaId !== null && !areaIds.has(r.areaId)) {
      throw invalid(`エリアが見つかりません（ルール id=${r.id} の areaId=${r.areaId}）`)
    }
  }
  for (const t of doc.tasks) {
    if (t.parentId !== null) {
      const parent = tasksById.get(t.parentId)
      if (!parent) {
        throw invalid(`親タスクが見つかりません（id=${t.id} の parentId=${t.parentId}）`)
      }
      if (parent.parentId !== null) {
        throw invalid(`サブタスクが入れ子になっています（id=${t.id}）`)
      }
    }
    if (hasAreas(doc) && t.areaId !== null && !areaIds.has(t.areaId)) {
      throw invalid(`エリアが見つかりません（id=${t.id} の areaId=${t.areaId}）`)
    }
    if (t.recurrenceRuleId !== null && !ruleIds.has(t.recurrenceRuleId)) {
      throw invalid(`生成元のルールが見つかりません（id=${t.id} の recurrenceRuleId=${t.recurrenceRuleId}）`)
    }
  }
}

function uniqueIds(ids: number[], label: string): Set<number> {
  const seen = new Set<number>()
  for (const id of ids) {
    if (seen.has(id)) {
      throw invalid(`${label}の id が重複しています（id=${id}）`)
    }
    seen.add(id)
  }
  return seen
}

/** DB の制約（CHECK・一意制約）に当たるもの */
function checkConstraints(db: Db) {
  const estimateOk = (m: number | null) => m === null || (m >= 1 && m <= 9999)
  const occurrences = new Set<string>()
  const ok =
    db.tasks.every((t) => {
      if (t.title.length > 200 || (t.memo !== null && t.memo.length > 10000)) {
        return false
      }
      if (t.dueTime !== null && t.dueDate === null) {
        return false
      }
      if ((t.status === 'DONE') !== (t.completedAt !== null) || !estimateOk(t.estimateMinutes)) {
        return false
      }
      if (t.recurrenceRuleId !== null && t.occurrenceDate !== null) {
        const key = `${t.recurrenceRuleId}/${t.occurrenceDate}`
        if (occurrences.has(key)) {
          return false
        }
        occurrences.add(key)
      }
      return true
    }) &&
    db.rules.every((r) => {
      const days = r.daysOfWeek !== null && r.daysOfWeek.length > 0 ? r.daysOfWeek : null
      const patternOk =
        r.patternType === 'WEEKLY'
          ? days !== null && r.dayOfMonth === null
          : r.patternType === 'MONTHLY'
            ? days === null &&
              r.dayOfMonth !== null &&
              (r.dayOfMonth === -1 || (r.dayOfMonth >= 1 && r.dayOfMonth <= 31))
            : days === null && r.dayOfMonth === null
      return (
        patternOk &&
        r.title.length <= 200 &&
        (r.memo === null || r.memo.length <= 10000) &&
        (r.endDate === null || r.endDate >= r.startDate) &&
        estimateOk(r.estimateMinutes) &&
        r.subtaskTemplates.every((t) => t.title.length <= 200 && estimateOk(t.estimateMinutes))
      )
    })
  if (!ok) {
    throw invalid(
      'データの内容が制約に違反しています（例：完了なのに完了日時がない、時刻だけの期限がある、目安時間が1〜9999分でない）',
    )
  }
}

/**
 * 全データを置き換える。dryRun なら検証と件数の確認だけで、何も変えない。
 * 置き換えたら、起動時と同じく今日までに生成すべき回があれば生成する。
 */
export function importJson(db: Db, json: string, dryRun: boolean): ImportSummary {
  const doc = readDocument(json)
  validateDocument(doc)
  const current = { tasks: db.tasks.length, rules: db.rules.length }
  const next = structuredClone(db)
  replaceAll(next, doc)
  checkConstraints(next)
  if (!dryRun) {
    db.tasks = next.tasks
    db.rules = next.rules
    db.areas = next.areas
    // 次に作るタスク・ルールの ID が、取り込んだ ID と重ならないようにする
    db.nextId = {
      task: Math.max(0, ...db.tasks.map((t) => t.id)) + 1,
      rule: Math.max(0, ...db.rules.map((r) => r.id)) + 1,
      area: Math.max(0, ...db.areas.map((a) => a.id)) + 1,
    }
    generateAll(db)
  }
  return { current, incoming: { tasks: doc.tasks!.length, rules: doc.rules!.length } }
}

function replaceAll(db: Db, doc: Doc) {
  const withAreas = hasAreas(doc)
  if (withAreas) {
    db.areas = doc.areas!.map((a, i) => ({ ...a!, name: a!.name.trim(), position: i }))
  }
  db.rules = doc.rules!.map((r) => {
    const { ...rule } = r as RuleRow & { _noPattern?: boolean }
    delete rule._noPattern
    return {
      ...rule,
      daysOfWeek: rule.daysOfWeek !== null && rule.daysOfWeek.length === 0 ? null : rule.daysOfWeek,
      areaId: withAreas ? rule.areaId : null,
      subtaskTemplates: rule.subtaskTemplates ?? [],
    }
  })
  // サブタスクのエリアは親に合わせる（ファイル側で食い違っていても、一覧の絞り込みで親子が分かれないように）
  const areaByTask = new Map(doc.tasks!.filter((t) => withAreas && t.areaId !== null).map((t) => [t.id, t.areaId]))
  db.tasks = doc.tasks!.map((t) => ({ ...t, areaId: areaByTask.get(t.parentId ?? t.id) ?? null }))
}

// ---- 自動バックアップ ---------------------------------------------------------------

function todayFileName(): string {
  return `orbit-auto-${today().replaceAll('-', '')}.json`
}

function fileDate(name: string): string {
  return name.slice(name.length - 'yyyyMMdd.json'.length)
}

function saveAuto(db: Db, backups: BackupStore) {
  const name = todayFileName()
  const json = JSON.stringify(exportDocument(db), null, 2)
  backups.list = [{ name, json, createdAt: nowIso() }, ...backups.list.filter((b) => b.name !== name)]
    .sort((a, b) => (fileDate(a.name) < fileDate(b.name) ? 1 : fileDate(a.name) > fileDate(b.name) ? -1 : 0))
    .slice(0, KEEP)
  backups.changed = true
}

/** 今日の分がまだなければ保存する。保存したら true */
export function runAutoBackupIfNeeded(db: Db, backups: BackupStore): boolean {
  if (backups.list.some((b) => b.name === todayFileName())) {
    return false
  }
  saveAuto(db, backups)
  return true
}

export function autoBackupStatus(backups: BackupStore): AutoBackupStatus {
  return {
    directory: 'この端末のブラウザの中',
    keep: KEEP,
    files: backups.list.map((b) => ({ name: b.name, size: new Blob([b.json]).size, createdAt: b.createdAt })),
    mirrorDirectory: null,
    mirrorError: null,
    mirrorFiles: [],
  }
}

/** 「今すぐバックアップ」。今日の分があっても、今の内容で作り直す */
export function runAutoBackupNow(db: Db, backups: BackupStore): AutoBackupStatus {
  saveAuto(db, backups)
  return autoBackupStatus(backups)
}

export function restoreAutoBackup(db: Db, backups: BackupStore, name: string, dryRun: boolean): ImportSummary {
  const backup = AUTO_NAME.test(name) ? backups.list.find((b) => b.name === name) : undefined
  if (!backup) {
    throw notFound('自動バックアップが見つかりません')
  }
  return importJson(db, backup.json, dryRun)
}

/** iPad 版にはフォルダーがないので、コピー先は設定できない */
export function setMirror() {
  return validation('mirrorDirectory', 'iPad 版ではコピー先を設定できません。手動バックアップで保存してください')
}
