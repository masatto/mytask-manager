import type {
  Priority,
  StatusChange,
  Task,
  TaskCounts,
  TaskDetail,
  TaskListItem,
  TaskListResponse,
  TaskStatus,
} from '../api/types.ts'
import { PRIORITIES, STATUSES } from '../api/types.ts'
import { checkAreaExists } from './areas.ts'
import {
  BodyReader,
  LocalApiError,
  blankToNull,
  notFound,
  subtasksIncomplete,
  unreadable,
  validation,
} from './errors.ts'
import { sumMinutes } from './estimates.ts'
import type { Db, TaskRow } from './store.ts'
import { isoMillis, isoToLocalDate, nowIso, nowLocalDateTime, startOfDayMillis, plusDays } from './time.ts'

/** タスクの読み書き（バックエンドの TaskService・TaskQueryService・TaskListBuilder。api-design 3章） */

const DONE_PAGE_MAX = 100
const SEARCH_MAX_ROWS = 100
const SEARCH_MAX_LENGTH = 100

const TITLE_REQUIRED = 'タイトルは必須です'
const TITLE_SIZE = 'タイトルは200文字以内で入力してください'
const MEMO_SIZE = 'メモは10000文字以内で入力してください'
const ESTIMATE_RANGE = '目安時間は1〜9999分で入力してください'

// ---- Task エンティティの振る舞い ---------------------------------------------------

export function isDone(task: TaskRow): boolean {
  return task.status === 'DONE'
}

export function isSubtask(task: TaskRow): boolean {
  return task.parentId !== null
}

function rootId(task: TaskRow): number {
  return task.parentId ?? task.id
}

/** 時刻ありはその時刻を過ぎたら、日付のみはその日が終わったら期限切れ。完了済みは期限切れにしない */
function isOverdue(task: TaskRow, now: string): boolean {
  if (isDone(task) || task.dueDate === null) {
    return false
  }
  if (task.dueTime === null) {
    return task.dueDate < now.slice(0, 10)
  }
  return `${task.dueDate}T${task.dueTime}:00` < now
}

/** ステータスを変え、完了日時を連動させる */
export function changeStatus(task: TaskRow, status: TaskStatus, now: string) {
  if (task.status === status) {
    return
  }
  task.status = status
  task.completedAt = status === 'DONE' ? now : null
}

export function newTask(
  db: Db,
  fields: {
    title: string
    memo: string | null
    dueDate: string | null
    dueTime: string | null
    priority: Priority
    parentId: number | null
    areaId: number | null
    estimateMinutes: number | null
  },
  now: string,
): TaskRow {
  const task: TaskRow = {
    id: db.nextId.task++,
    ...fields,
    status: 'TODO',
    completedAt: null,
    recurrenceRuleId: null,
    occurrenceDate: null,
    createdAt: now,
    updatedAt: now,
  }
  db.tasks.push(task)
  return task
}

export function findTask(db: Db, id: number): TaskRow {
  const task = db.tasks.find((t) => t.id === id)
  if (!task) {
    throw notFound('タスクが見つかりません')
  }
  return task
}

function subtasksOf(db: Db, parentId: number): TaskRow[] {
  return db.tasks.filter((t) => t.parentId === parentId).sort((a, b) => a.id - b.id)
}

// ---- レスポンスへの変換 -----------------------------------------------------------

function ruleTitles(db: Db): Map<number, string> {
  return new Map(db.rules.map((r) => [r.id, r.title]))
}

export function toResponse(task: TaskRow, now: string, titles: Map<number, string>): Task {
  return {
    id: task.id,
    title: task.title,
    memo: task.memo,
    dueDate: task.dueDate,
    dueTime: task.dueTime,
    priority: task.priority,
    status: task.status,
    completedAt: task.completedAt,
    overdue: isOverdue(task, now),
    parentId: task.parentId,
    recurrence:
      task.occurrenceDate === null
        ? null
        : {
            ruleId: task.recurrenceRuleId,
            ruleTitle: task.recurrenceRuleId === null ? null : (titles.get(task.recurrenceRuleId) ?? null),
            occurrenceDate: task.occurrenceDate,
          },
    areaId: task.areaId,
    estimateMinutes: task.estimateMinutes,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
  }
}

// ---- 一覧の行の組み立て（TaskListBuilder） ------------------------------------------

const PRIORITY_ORDER: Record<Priority, number> = { HIGH: 0, MEDIUM: 1, LOW: 2 }

/** null を最後にする比較 */
function compareNullsLast(a: string | null, b: string | null): number {
  if (a === b) {
    return 0
  }
  if (a === null) {
    return 1
  }
  if (b === null) {
    return -1
  }
  return a < b ? -1 : 1
}

/** 期限の早い順（日付なしは最後、同日の時刻なしはその日の最後） */
function byDue(a: TaskRow, b: TaskRow): number {
  return compareNullsLast(a.dueDate, b.dueDate) || compareNullsLast(a.dueTime, b.dueTime)
}

/** 完了済み以外のビューの並び順：期限日 → 期限時刻 → 優先度 → 作成日時 */
function openOrder(a: TaskListItem, b: TaskListItem): number {
  return (
    compareNullsLast(a.viewDate, b.viewDate) ||
    compareNullsLast(a.viewTime, b.viewTime) ||
    PRIORITY_ORDER[a.task.priority] - PRIORITY_ORDER[b.task.priority] ||
    isoMillis(a.task.createdAt) - isoMillis(b.task.createdAt) ||
    a.task.id - b.task.id
  )
}

/** 親IDごとにまとめる（入力の順序を保つ） */
function group(matched: TaskRow[]): Map<number, TaskRow[]> {
  const groups = new Map<number, TaskRow[]>()
  for (const task of matched) {
    const key = rootId(task)
    const list = groups.get(key)
    if (list) {
      list.push(task)
    } else {
      groups.set(key, [task])
    }
  }
  return groups
}

class ListBuilder {
  private readonly db: Db
  private readonly now: string
  private readonly titles: Map<number, string>

  constructor(db: Db, now: string) {
    this.db = db
    this.now = now
    this.titles = ruleTitles(db)
  }

  buildOpen(matched: TaskRow[]): TaskListItem[] {
    return [...group(matched)].map(([root, tasks]) => this.toOpenItem(root, tasks)).sort(openOrder)
  }

  /** matched は完了日時の新しい順であること（その順を保つ） */
  buildDone(matched: TaskRow[]): TaskListItem[] {
    return [...group(matched)].map(([root, tasks]) => this.toDoneItem(root, tasks))
  }

  private toOpenItem(root: number, matched: TaskRow[]): TaskListItem {
    const first = matched.reduce((min, t) => (byDue(t, min) < 0 ? t : min))
    const overdue = matched.some((t) => isOverdue(t, this.now))
    return this.toItem(root, matched, first.dueDate, first.dueTime, overdue)
  }

  private toDoneItem(root: number, matched: TaskRow[]): TaskListItem {
    const latest = matched.reduce((max, t) => (isoMillis(t.completedAt!) > isoMillis(max.completedAt!) ? t : max))
    return this.toItem(root, matched, isoToLocalDate(latest.completedAt!), null, false)
  }

  private toItem(
    root: number,
    matched: TaskRow[],
    viewDate: string | null,
    viewTime: string | null,
    viewOverdue: boolean,
  ): TaskListItem {
    const parent = findTask(this.db, root)
    const allSubtasks = subtasksOf(this.db, root)
    const parentMatched = matched.some((t) => !isSubtask(t))
    const matchedIds = new Set(matched.map((t) => t.id))
    const shown = parentMatched ? allSubtasks : allSubtasks.filter((t) => matchedIds.has(t.id))
    return {
      task: this.toResponse(parent),
      contextOnly: !parentMatched,
      subtasks: shown.map((t) => this.toResponse(t)),
      progress: { done: allSubtasks.filter(isDone).length, total: allSubtasks.length },
      viewDate,
      viewTime,
      viewOverdue,
    }
  }

  private toResponse(task: TaskRow): Task {
    return toResponse(task, this.now, this.titles)
  }
}

// ---- 一覧・件数 ---------------------------------------------------------------

type OpenView = 'today' | 'upcoming' | 'no-due'
const VIEWS = ['today', 'upcoming', 'no-due', 'done', 'done-today'] as const

function inArea(tasks: TaskRow[], areaId: number | null): TaskRow[] {
  return areaId === null ? tasks : tasks.filter((t) => t.areaId === areaId)
}

function openTasks(db: Db, areaId: number | null): TaskRow[] {
  return inArea(
    db.tasks.filter((t) => !isDone(t)),
    areaId,
  )
}

/** 今日完了にした親タスク（完了日時の新しい順） */
function doneToday(db: Db, day: string): TaskRow[] {
  const from = startOfDayMillis(day)
  const to = startOfDayMillis(plusDays(day, 1))
  return db.tasks
    .filter((t) => t.parentId === null && t.completedAt !== null)
    .filter((t) => isoMillis(t.completedAt!) >= from && isoMillis(t.completedAt!) < to)
    .sort((a, b) => isoMillis(b.completedAt!) - isoMillis(a.completedAt!) || b.id - a.id)
}

/**
 * ビューの判定に使う期限日。期限のないサブタスクは親の期限に従う
 * （期限ありの親の下にある期限なしのサブタスクで、親が「期限なし」ビューにまで出てしまわないように）
 */
function effectiveDueDate(task: TaskRow, openById: Map<number, TaskRow>): string | null {
  if (task.dueDate !== null || !isSubtask(task)) {
    return task.dueDate
  }
  return openById.get(task.parentId!)?.dueDate ?? null
}

function matchedOpen(view: OpenView, open: TaskRow[], day: string): TaskRow[] {
  const openById = new Map(open.map((t) => [t.id, t]))
  const condition = (due: string | null) => {
    switch (view) {
      case 'today':
        return due !== null && due <= day
      case 'upcoming':
        return due !== null && due > day
      case 'no-due':
        return due === null
    }
  }
  return open.filter((t) => condition(effectiveDueDate(t, openById)))
}

function openItems(db: Db, view: OpenView, open: TaskRow[], now: string): TaskListItem[] {
  return new ListBuilder(db, now).buildOpen(matchedOpen(view, open, now.slice(0, 10)))
}

export function listTasks(db: Db, params: URLSearchParams): TaskListResponse {
  const view = params.get('view')
  if (view === null) {
    throw unreadable()
  }
  if (!(VIEWS as readonly string[]).includes(view)) {
    throw validation('view', 'view の値が不正です')
  }
  const areaId = longParam(params, 'area')
  const now = nowLocalDateTime()
  switch (view as (typeof VIEWS)[number]) {
    case 'done-today': {
      const matched = inArea(doneToday(db, now.slice(0, 10)), areaId)
      return { items: new ListBuilder(db, now).buildDone(matched), hasMore: false }
    }
    case 'done':
      return listDone(db, intParam(params, 'offset', 0), intParam(params, 'limit', 100), now, areaId)
    default:
      return { items: openItems(db, view as OpenView, openTasks(db, areaId), now), hasMore: false }
  }
}

function listDone(db: Db, offset: number, limit: number, now: string, areaId: number | null): TaskListResponse {
  if (offset < 0 || limit < 1 || limit > DONE_PAGE_MAX) {
    throw validation('limit', 'offset/limit の値が不正です')
  }
  // ページングは「行（親単位）」で行う。完了日時の新しい順にまとめてから切り出す
  const done = inArea(
    db.tasks.filter(isDone).sort((a, b) => isoMillis(b.completedAt!) - isoMillis(a.completedAt!) || b.id - a.id),
    areaId,
  )
  const groups = [...group(done).values()]
  const matched = groups.slice(offset, offset + limit).flat()
  return { items: new ListBuilder(db, now).buildDone(matched), hasMore: groups.length > offset + limit }
}

export function countTasks(db: Db, params: URLSearchParams): TaskCounts {
  const areaId = longParam(params, 'area')
  const now = nowLocalDateTime()
  const day = now.slice(0, 10)
  const open = openTasks(db, areaId)
  const todayTasks = matchedOpen('today', open, day)
  const todayItems = new ListBuilder(db, now).buildOpen(todayTasks)
  return {
    today: todayItems.length,
    overdue: todayItems.filter((i) => i.viewOverdue).length,
    upcoming: openItems(db, 'upcoming', open, now).length,
    noDue: openItems(db, 'no-due', open, now).length,
    doneToday: inArea(doneToday(db, day), areaId).length,
    todayEstimateMinutes: remainingEstimate(db, todayTasks),
  }
}

/** 今日ビューに出ている作業の残りの目安。サブタスクに目安がある親は、親の目安を数えずサブタスクの目安を数える */
function remainingEstimate(db: Db, todayTasks: TaskRow[]): number | null {
  const parentIds = new Set(todayTasks.filter((t) => !isSubtask(t)).map((t) => t.id))
  const estimatedBySubtasks = new Set(
    db.tasks
      .filter((s) => s.parentId !== null && parentIds.has(s.parentId) && s.estimateMinutes !== null)
      .map((s) => s.parentId!),
  )
  return sumMinutes(
    todayTasks.filter((t) => isSubtask(t) || !estimatedBySubtasks.has(t.id)).map((t) => t.estimateMinutes),
  )
}

// ---- 検索 ---------------------------------------------------------------------

export function searchTasks(db: Db, params: URLSearchParams): TaskListResponse {
  const query = (params.get('q') ?? '').trim()
  if (query === '' || query.length > SEARCH_MAX_LENGTH) {
    throw validation('q', `検索語は1〜${SEARCH_MAX_LENGTH}文字で入力してください`)
  }
  const areaId = longParam(params, 'area')
  const now = nowLocalDateTime()
  const needle = query.toLowerCase()
  const matched = inArea(
    [...db.tasks]
      .sort((a, b) => a.id - b.id)
      .filter((t) => t.title.toLowerCase().includes(needle) || (t.memo ?? '').toLowerCase().includes(needle)),
    areaId,
  )
  const open = matched.filter((t) => !isDone(t))
  const done = matched.filter(isDone).sort((a, b) => isoMillis(b.completedAt!) - isoMillis(a.completedAt!))
  const openRows = new ListBuilder(db, now).buildOpen(open)
  // 同じ親の行が未完了側にあれば、完了済み側には出さない（行の重複を避ける）
  const openRoots = new Set(openRows.map((i) => i.task.id))
  const doneOnly = done.filter((t) => !openRoots.has(rootId(t)))
  const rows = [...openRows, ...new ListBuilder(db, now).buildDone(doneOnly)]
  return { items: rows.slice(0, SEARCH_MAX_ROWS), hasMore: rows.length > SEARCH_MAX_ROWS }
}

// ---- 詳細 ---------------------------------------------------------------------

/** 親なら全サブタスクを、サブタスクなら親のIDとタイトルを付けて返す */
export function getTask(db: Db, id: number): TaskDetail {
  const task = findTask(db, id)
  const now = nowLocalDateTime()
  const titles = ruleTitles(db)
  if (isSubtask(task)) {
    const parent = findTask(db, task.parentId!)
    return { ...toResponse(task, now, titles), parent: { id: parent.id, title: parent.title } }
  }
  return {
    ...toResponse(task, now, titles),
    subtasks: subtasksOf(db, id).map((t) => toResponse(t, now, titles)),
  }
}

// ---- 作成・更新・削除 -------------------------------------------------------------

function validateDue(dueDate: string | null, dueTime: string | null) {
  if (dueDate === null && dueTime !== null) {
    throw validation('dueTime', '時刻だけの期限は設定できません。日付も入力してください')
  }
}

export function createTask(db: Db, body: unknown): Task {
  const r = new BodyReader(body)
  const title = r.requiredText('title', 200, TITLE_REQUIRED, TITLE_SIZE)
  const memo = r.optionalText('memo', 10000, MEMO_SIZE)
  const dueDate = r.date('dueDate')
  const dueTime = r.time('dueTime')
  const priority = r.enumValue('priority', PRIORITIES)
  const parentId = r.integer('parentId')
  const areaId = r.integer('areaId')
  const estimateMinutes = r.estimate('estimateMinutes', ESTIMATE_RANGE)
  r.check()

  validateDue(dueDate, dueTime)
  const now = nowIso()
  const parent = parentId === null ? null : findParentForNewSubtask(db, parentId)
  if (parent === null) {
    checkAreaExists(db, areaId, 'areaId')
  }
  const task = newTask(
    db,
    {
      title: title.trim(),
      memo: blankToNull(memo),
      dueDate,
      dueTime,
      priority: priority ?? 'MEDIUM',
      parentId,
      // サブタスクは親のエリアに入る
      areaId: parent === null ? areaId : parent.areaId,
      estimateMinutes,
    },
    now,
  )
  // 完了済みの親に未完了のサブタスクが加わったら、親を進行中に戻す
  if (parent !== null && isDone(parent)) {
    changeStatus(parent, 'IN_PROGRESS', now)
    parent.updatedAt = now
  }
  return toResponse(task, nowLocalDateTime(), ruleTitles(db))
}

function findParentForNewSubtask(db: Db, parentId: number): TaskRow {
  const parent = db.tasks.find((t) => t.id === parentId)
  if (!parent) {
    throw validation('parentId', '親タスクが見つかりません')
  }
  if (isSubtask(parent)) {
    throw new LocalApiError(400, 'NESTED_SUBTASK', 'サブタスクの下にサブタスクは作れません')
  }
  return parent
}

/** 全項目を置き換える（送られなかった項目は null になる。api-design 3.6） */
export function updateTask(db: Db, id: number, body: unknown): Task {
  const r = new BodyReader(body)
  const title = r.requiredText('title', 200, TITLE_REQUIRED, TITLE_SIZE)
  const memo = r.optionalText('memo', 10000, MEMO_SIZE)
  const dueDate = r.date('dueDate')
  const dueTime = r.time('dueTime')
  const priority = r.requiredEnum('priority', PRIORITIES, '優先度は必須です')
  const status = r.requiredEnum('status', STATUSES, 'ステータスは必須です')
  const areaId = r.integer('areaId')
  const estimateMinutes = r.estimate('estimateMinutes', ESTIMATE_RANGE)
  r.check()

  validateDue(dueDate, dueTime)
  const task = findTask(db, id)
  const now = nowIso()
  // 一括完了の指定はできないので、未完了のサブタスクが残る親を完了にすると 409 になる
  applyStatus(db, task, status, false, now, [])
  task.title = title.trim()
  task.memo = blankToNull(memo)
  task.dueDate = dueDate
  task.dueTime = dueTime
  task.priority = priority
  task.estimateMinutes = estimateMinutes
  task.updatedAt = now
  // サブタスクのエリアは親に合わせるので、親から受け取った areaId だけを使う
  if (!isSubtask(task) && task.areaId !== areaId) {
    checkAreaExists(db, areaId, 'areaId')
    task.areaId = areaId
    for (const sub of db.tasks) {
      if (sub.parentId === task.id) {
        sub.areaId = areaId
      }
    }
  }
  return toResponse(task, nowLocalDateTime(), ruleTitles(db))
}

export function deleteTask(db: Db, id: number) {
  findTask(db, id)
  // サブタスクも一緒に削除する（DB の ON DELETE CASCADE と同じ）
  db.tasks = db.tasks.filter((t) => t.id !== id && t.parentId !== id)
}

// ---- ステータス -----------------------------------------------------------------

export function changeTaskStatus(db: Db, id: number, body: unknown): { changed: StatusChange[] } {
  const r = new BodyReader(body)
  const status = r.requiredEnum('status', STATUSES, 'ステータスは必須です')
  const completeSubtasks = r.boolean('completeSubtasks')
  r.check()
  const task = findTask(db, id)
  const changed: StatusChange[] = []
  applyStatus(db, task, status, completeSubtasks === true, nowIso(), changed)
  return { changed }
}

/**
 * ステータスを変更し、親子の連動を行う（api-design 3.7）。
 * 親を完了にするとき、未完了のサブタスクがあれば 409。completeSubtasks なら一緒に完了にする。
 * 完了済みの親の下でサブタスクを未完了に戻したら、親を進行中に戻す。
 */
function applyStatus(
  db: Db,
  task: TaskRow,
  status: TaskStatus,
  completeSubtasks: boolean,
  now: string,
  changed: StatusChange[],
) {
  if (task.status === status) {
    return
  }
  if (!isSubtask(task) && status === 'DONE') {
    const incomplete = subtasksOf(db, task.id).filter((t) => !isDone(t))
    if (incomplete.length > 0 && !completeSubtasks) {
      throw subtasksIncomplete(incomplete.length)
    }
    incomplete.forEach((sub) => setStatus(sub, 'DONE', now, changed))
  }
  setStatus(task, status, now, changed)
  if (isSubtask(task) && status !== 'DONE') {
    const parent = findTask(db, task.parentId!)
    if (isDone(parent)) {
      setStatus(parent, 'IN_PROGRESS', now, changed)
    }
  }
}

function setStatus(task: TaskRow, status: TaskStatus, now: string, changed: StatusChange[]) {
  changed.push({ id: task.id, previousStatus: task.status, status })
  changeStatus(task, status, now)
  task.updatedAt = now
}

/** 「元に戻す」用。連動は行わず、指定どおりに設定する（api-design 3.8） */
export function restoreStatuses(db: Db, body: unknown) {
  const r = new BodyReader(body)
  const changes = r.array('changes')
  if (changes === null || changes.length === 0) {
    r.addError('changes', 'must not be empty')
  }
  const parsed = (changes ?? []).map((c, i) => {
    const cr = r.nested(`changes[${i}]`, c)
    if (cr === null) {
      throw unreadable()
    }
    const id = cr.integer('id')
    const status = cr.enumValue('status', STATUSES)
    if (id === null) {
      cr.addError('id', 'must not be null')
    }
    if (status === null) {
      cr.addError('status', 'must not be null')
    }
    return { id: id!, status: status! }
  })
  r.check()
  const ids = new Set(parsed.map((c) => c.id))
  const tasks = new Map(db.tasks.filter((t) => ids.has(t.id)).map((t) => [t.id, t]))
  if (tasks.size !== ids.size) {
    throw notFound('タスクが見つかりません')
  }
  const now = nowIso()
  for (const change of parsed) {
    const task = tasks.get(change.id)!
    changeStatus(task, change.status, now)
    task.updatedAt = now
  }
}

// ---- クエリパラメーター ------------------------------------------------------------

/** Long のパラメーター（省略・空なら null。数値でなければ 400） */
export function longParam(params: URLSearchParams, name: string): number | null {
  const value = params.get(name)
  if (value === null || value === '') {
    return null
  }
  if (!/^-?\d+$/.test(value)) {
    throw unreadable()
  }
  return Number(value)
}

function intParam(params: URLSearchParams, name: string, fallback: number): number {
  return longParam(params, name) ?? fallback
}
