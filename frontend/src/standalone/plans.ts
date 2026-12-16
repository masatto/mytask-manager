import type { PlanImportResult, PlanImportRow, PlanImportRuleRow } from '../api/planImport.ts'
import type { Plan, PlanState, PlanStep, SubtaskSchedule } from '../api/plans.ts'
import type { FieldError } from '../api/client.ts'
import type { PatternType, Priority, Weekday } from '../api/types.ts'
import { checkAreaExists } from './areas.ts'
import { BodyReader, notFound, unreadable, validation, validationErrors } from './errors.ts'
import { remainingEstimate, sumMinutes, totalEstimate } from './estimates.ts'
import { createRule, nextOccurrences } from './rules.ts'
import type { Db, TaskRow } from './store.ts'
import { changeStatus, isDone, newTask } from './tasks.ts'
import { daysBetween, nowIso, parseDate, parseTime, plusDays, today } from './time.ts'

/** 計画の取り込みと進み具合（バックエンドの PlanImportService・PlanProgressService・SubtaskScheduler。api-design 9・11章） */

// ---- サブタスクの期限の割り振り（SubtaskScheduler） ---------------------------------

/** 期間の始まり。前のステップの期限の翌日。期限がない・それが過ぎているなら今日 */
function windowStart(previousDue: string | null, day: string): string {
  if (previousDue === null) {
    return day
  }
  const next = plusDays(previousDue, 1)
  return next < day ? day : next
}

/** 目安時間の割合で日付を進め、最後のサブタスクが親の期限に来るようにする */
function spread(start: string, due: string, estimates: (number | null)[]): string[] {
  if (estimates.length === 0) {
    return []
  }
  const days = daysBetween(start, due) + 1
  if (days <= 1) {
    return estimates.map(() => due)
  }
  const present = estimates.filter((e): e is number => e !== null && e > 0)
  const fallback = present.length === 0 ? 1 : present.reduce((a, b) => a + b, 0) / present.length
  const weights = estimates.map((e) => (e === null || e <= 0 ? fallback : e))
  const total = weights.reduce((a, b) => a + b, 0)
  const dates: string[] = []
  let cumulative = 0
  for (const weight of weights) {
    cumulative += weight
    // 割り算の誤差で 2.0000001 のような値を 3 に切り上げないよう、わずかに引いてから切り上げる
    const index = Math.ceil((cumulative / total) * days - 1e-9) - 1
    dates.push(plusDays(start, Math.min(Math.max(index, 0), days - 1)))
  }
  return dates
}

// ---- 計画の取り込み（PlanImportService） ---------------------------------------------

type ParsedTask = {
  title: string
  memo: string | null
  dueDate: string | null
  dueTime: string | null
  priority: Priority
  /** JSON に優先度が書かれていたか（更新のとき、書かれていなければ今の優先度を残す） */
  priorityGiven: boolean
  done: boolean
  estimateMinutes: number | null
  subtasks: ParsedTask[]
  scheduled: boolean
}

const TITLE_REQUIRED = 'タイトルは必須です'
const TITLE_SIZE = 'タイトルは200文字以内にしてください'
const MEMO_SIZE = 'メモは10000文字以内にしてください'
const ESTIMATE_RANGE = '目安時間は1〜9999分にしてください'

type RawTask = {
  title: string
  memo: string | null
  dueDate: string | null
  dueTime: string | null
  priority: string | null
  done: boolean | null
  estimateMinutes: number | null
}

function readRawTask(r: BodyReader): RawTask {
  return {
    title: r.requiredText('title', 200, TITLE_REQUIRED, TITLE_SIZE),
    memo: r.optionalText('memo', 10000, MEMO_SIZE),
    dueDate: r.string('dueDate'),
    dueTime: r.string('dueTime'),
    priority: r.string('priority'),
    done: r.boolean('done'),
    estimateMinutes: r.estimate('estimateMinutes', ESTIMATE_RANGE),
  }
}

function parsePriority(path: string, value: string | null, errors: FieldError[]): Priority {
  if (value === null) {
    return 'MEDIUM'
  }
  const upper = value.trim().toUpperCase()
  if (upper === 'HIGH' || upper === 'MEDIUM' || upper === 'LOW') {
    return upper
  }
  errors.push({ field: `${path}.priority`, message: '優先度は HIGH / MEDIUM / LOW のどれかです' })
  return 'MEDIUM'
}

/** 日付・時刻・優先度を解釈する。誤りはすべての項目について集めてから返す */
function parseOne(path: string, t: RawTask, subtasks: ParsedTask[], errors: FieldError[]): ParsedTask {
  let date: string | null = null
  if (t.dueDate !== null) {
    date = parseDate(t.dueDate)
    if (date === null) {
      errors.push({ field: `${path}.dueDate`, message: '日付は YYYY-MM-DD で指定してください' })
    }
  }
  let time: string | null = null
  if (t.dueTime !== null) {
    time = parseTime(t.dueTime)
    if (time === null) {
      errors.push({ field: `${path}.dueTime`, message: '時刻は HH:mm で指定してください' })
    }
    if (t.dueDate === null) {
      errors.push({ field: `${path}.dueTime`, message: '時刻だけの期限は設定できません。日付も指定してください' })
    }
  }
  const priority = parsePriority(path, t.priority, errors)
  return {
    title: t.title.trim(),
    memo: t.memo === null || t.memo.trim() === '' ? null : t.memo,
    dueDate: date,
    dueTime: time,
    priority,
    priorityGiven: t.priority !== null,
    done: t.done === true,
    estimateMinutes: t.estimateMinutes,
    subtasks,
    scheduled: false,
  }
}

function scheduleImported(tasks: ParsedTask[], day: string): ParsedTask[] {
  let previousDue: string | null = null
  return tasks.map((task) => {
    const target = task.dueDate !== null && !task.done
    const result = target ? { ...task, subtasks: scheduledSubtasks(task, windowStart(previousDue, day)) } : task
    // 完了の親の期限は次の期間を縛らない
    if (task.done) {
      previousDue = null
    } else if (task.dueDate !== null) {
      previousDue = task.dueDate
    }
    return result
  })
}

function scheduledSubtasks(parent: ParsedTask, start: string): ParsedTask[] {
  const targetIndexes = parent.subtasks.flatMap((s, i) => (s.dueDate === null && !s.done ? [i] : []))
  const dates = spread(
    start,
    parent.dueDate!,
    targetIndexes.map((i) => parent.subtasks[i].estimateMinutes),
  )
  const subtasks = [...parent.subtasks]
  targetIndexes.forEach((i, k) => {
    subtasks[i] = { ...subtasks[i], dueDate: dates[k], dueTime: null, scheduled: true }
  })
  return subtasks
}

export function importPlan(db: Db, body: unknown, dryRun: boolean): PlanImportResult {
  const r = new BodyReader(body)
  const areaId = r.integer('areaId')
  const scheduleSubtasks = r.boolean('scheduleSubtasks')
  const updateExisting = r.boolean('updateExisting')
  const rawTasks = r.array('tasks') ?? []
  if (rawTasks.length > 100) {
    r.addError('tasks', '親タスクは100件までです')
  }
  const rawRuleList = r.array('rules') ?? []
  if (rawRuleList.length > 50) {
    r.addError('rules', '繰り返しは50件までです')
  }
  const raws = rawTasks.map((t, i) => {
    const tr = r.nested(`tasks[${i}]`, t)
    if (tr === null) {
      throw unreadable()
    }
    const task = readRawTask(tr)
    const rawSubs = tr.array('subtasks')
    if (rawSubs !== null && rawSubs.length > 50) {
      tr.addError('subtasks', 'サブタスクは50件までです')
    }
    const subs = (rawSubs ?? []).map((s, j) => {
      const sr = tr.nested(`subtasks[${j}]`, s)
      if (sr === null) {
        throw unreadable()
      }
      return readRawTask(sr)
    })
    return { task, subs }
  })
  const rawRules = rawRuleList.map((x, i) => {
    const rr = r.nested(`rules[${i}]`, x)
    if (rr === null) {
      throw unreadable()
    }
    return readRawRule(rr)
  })
  r.check()

  if (raws.length === 0 && rawRules.length === 0) {
    throw validation('tasks', 'タスクも繰り返しも1件もありません')
  }
  checkAreaExists(db, areaId, 'areaId')
  const day = today()
  const errors: FieldError[] = []
  let parsed = raws.map(({ task, subs }, i) => {
    const path = `tasks[${i}]`
    const subtasks = subs.map((s, j) => parseOne(`${path}.subtasks[${j}]`, s, [], errors))
    return parseOne(path, task, subtasks, errors)
  })
  const parsedRules = parseRules(rawRules, day, errors)
  if (errors.length > 0) {
    throw validationErrors(errors)
  }
  if (scheduleSubtasks !== false) {
    parsed = scheduleImported(parsed, day)
  }
  const now = nowIso()
  const seen = new Set<string>()
  const rows: PlanImportRow[] = []
  let created = 0
  let updated = 0
  for (const p of parsed) {
    const repeated = seen.has(p.title)
    seen.add(p.title)
    const sameTitle = db.tasks.filter((t) => t.parentId === null && t.title === p.title).sort((a, b) => a.id - b.id)
    if (!repeated && sameTitle.length === 0) {
      created++
      rows.push(createRow('CREATE', dryRun ? null : save(db, p, areaId, now), p))
      continue
    }
    const target = repeated || updateExisting !== true ? undefined : sameTitle.find((t) => !isDone(t))
    if (target === undefined) {
      rows.push(createRow('SKIP_DUPLICATE', null, p))
      continue
    }
    updated++
    rows.push(updateTask(db, target, p, now, dryRun))
  }
  const ruleRows = importRules(db, parsedRules, areaId, day, dryRun)
  const rulesCreated = ruleRows.filter((row) => row.action === 'CREATE').length
  return {
    created,
    updated,
    skipped: rows.length - created - updated,
    tasks: rows,
    rulesCreated,
    rulesSkipped: ruleRows.length - rulesCreated,
    rules: ruleRows,
  }
}

// ---- 繰り返しルールの取り込み（api-design 9.2） --------------------------------------

/** 確認画面に出す、繰り返しの次の発生日の数 */
const NEXT_DATES = 3
const PATTERN_TYPES: readonly PatternType[] = ['DAILY', 'WEEKLY', 'MONTHLY', 'MANUAL']
const WEEKDAYS: readonly Weekday[] = ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN']

type RawRule = {
  title: string
  memo: string | null
  priority: string | null
  dueTime: string | null
  pattern: { type: string; daysOfWeek: (string | null)[] | null; dayOfMonth: number | null }
  startDate: string | null
  endDate: string | null
  estimateMinutes: number | null
  subtasks: { title: string; priority: string | null; estimateMinutes: number | null }[]
}

type ParsedPattern = { type: PatternType; daysOfWeek: Weekday[] | null; dayOfMonth: number | null }

type ParsedRule = {
  title: string
  memo: string | null
  priority: Priority
  dueTime: string | null
  pattern: ParsedPattern
  startDate: string
  endDate: string | null
  estimateMinutes: number | null
  templates: { title: string; priority: Priority; estimateMinutes: number | null }[]
}

/** Jackson と同じく、数値・真偽値は文字列として受け付ける */
function scalarString(value: unknown): string | null {
  if (value === null || value === undefined) {
    return null
  }
  if (typeof value === 'string') {
    return value
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value)
  }
  throw unreadable()
}

/** PlanRule の Bean Validation に当たる部分 */
function readRawRule(r: BodyReader): RawRule {
  const title = r.requiredText('title', 200, TITLE_REQUIRED, TITLE_SIZE)
  const memo = r.optionalText('memo', 10000, MEMO_SIZE)
  const priority = r.string('priority')
  const dueTime = r.string('dueTime')
  const pr = r.nested('pattern')
  let pattern: RawRule['pattern'] = { type: '', daysOfWeek: null, dayOfMonth: null }
  if (pr === null) {
    r.addError('pattern', 'パターンは必須です')
  } else {
    const type = pr.string('type')
    if (type === null || type.trim() === '') {
      pr.addError('type', 'パターンの種類は必須です')
    }
    const days = pr.array('daysOfWeek')
    pattern = { type: type ?? '', daysOfWeek: days === null ? null : days.map(scalarString), dayOfMonth: pr.integer('dayOfMonth') }
  }
  const startDate = r.string('startDate')
  const endDate = r.string('endDate')
  const estimateMinutes = r.estimate('estimateMinutes', ESTIMATE_RANGE)
  const rawSubs = r.array('subtasks') ?? []
  if (rawSubs.length > 20) {
    r.addError('subtasks', 'サブタスクのひな形は20件までです')
  }
  const subtasks = rawSubs.map((x, j) => {
    const sr = r.nested(`subtasks[${j}]`, x)
    if (sr === null) {
      throw unreadable()
    }
    return {
      title: sr.requiredText('title', 200, TITLE_REQUIRED, TITLE_SIZE),
      priority: sr.string('priority'),
      estimateMinutes: sr.estimate('estimateMinutes', ESTIMATE_RANGE),
    }
  })
  return { title, memo, priority, dueTime, pattern, startDate, endDate, estimateMinutes, subtasks }
}

function parseDateField(field: string, value: string | null, errors: FieldError[]): string | null {
  if (value === null) {
    return null
  }
  const date = parseDate(value)
  if (date === null) {
    errors.push({ field, message: '日付は YYYY-MM-DD で指定してください' })
  }
  return date
}

/** 開始日を省略したら今日から。パターンの項目間の決まりはルールの画面と同じ */
function parseRules(rules: RawRule[], day: string, errors: FieldError[]): ParsedRule[] {
  const result: ParsedRule[] = []
  rules.forEach((rr, i) => {
    const path = `rules[${i}]`
    const before = errors.length
    const priority = parsePriority(path, rr.priority, errors)
    let dueTime: string | null = null
    if (rr.dueTime !== null) {
      dueTime = parseTime(rr.dueTime)
      if (dueTime === null) {
        errors.push({ field: `${path}.dueTime`, message: '時刻は HH:mm で指定してください' })
      }
    }
    const startDate = rr.startDate === null ? day : parseDateField(`${path}.startDate`, rr.startDate, errors)
    const endDate = parseDateField(`${path}.endDate`, rr.endDate, errors)
    if (startDate !== null && endDate !== null && endDate < startDate) {
      errors.push({ field: `${path}.endDate`, message: '終了日は開始日以降にしてください' })
    }
    const pattern = parsePattern(`${path}.pattern`, rr.pattern, errors)
    const templates = rr.subtasks.map((t, j) => ({
      title: t.title.trim(),
      priority: parsePriority(`${path}.subtasks[${j}]`, t.priority, errors),
      estimateMinutes: t.estimateMinutes,
    }))
    if (errors.length > before) {
      return
    }
    result.push({
      title: rr.title.trim(),
      memo: rr.memo === null || rr.memo.trim() === '' ? null : rr.memo,
      priority,
      dueTime,
      pattern: pattern!,
      startDate: startDate!,
      endDate,
      estimateMinutes: rr.estimateMinutes,
      templates,
    })
  })
  return result
}

/** パターンの種類に要らない項目（毎日の曜日など）は捨てる */
function parsePattern(path: string, p: RawRule['pattern'], errors: FieldError[]): ParsedPattern | null {
  const type = p.type.trim().toUpperCase()
  if (!(PATTERN_TYPES as readonly string[]).includes(type)) {
    errors.push({ field: `${path}.type`, message: '繰り返しの種類は DAILY / WEEKLY / MONTHLY / MANUAL のどれかです' })
    return null
  }
  switch (type as PatternType) {
    case 'WEEKLY': {
      const names = p.daysOfWeek ?? []
      if (names.length === 0) {
        errors.push({ field: `${path}.daysOfWeek`, message: '曜日を1つ以上指定してください' })
        return null
      }
      const set = new Set<string>()
      for (const name of names) {
        const upper = (name ?? '').trim().toUpperCase()
        if (!(WEEKDAYS as readonly string[]).includes(upper)) {
          errors.push({
            field: `${path}.daysOfWeek`,
            message: '曜日は MON / TUE / WED / THU / FRI / SAT / SUN で指定してください',
          })
          return null
        }
        set.add(upper)
      }
      // EnumSet と同じく月曜始まりの順にする
      return { type: 'WEEKLY', daysOfWeek: WEEKDAYS.filter((w) => set.has(w)), dayOfMonth: null }
    }
    case 'MONTHLY': {
      const day = p.dayOfMonth
      if (day === null || (day !== -1 && (day < 1 || day > 31))) {
        errors.push({ field: `${path}.dayOfMonth`, message: '日付は1〜31、末日は -1 で指定してください' })
        return null
      }
      return { type: 'MONTHLY', daysOfWeek: null, dayOfMonth: day }
    }
    default:
      return { type: type as PatternType, daysOfWeek: null, dayOfMonth: null }
  }
}

/** 登録はルールの画面と同じ処理（createRule）で行うので、今日が発生日ならその回のタスクもすぐに作られる */
function importRules(
  db: Db,
  rules: ParsedRule[],
  areaId: number | null,
  day: string,
  dryRun: boolean,
): PlanImportRuleRow[] {
  const seen = new Set<string>()
  return rules.map((p) => {
    const duplicate = seen.has(p.title) || db.rules.some((r) => r.title === p.title)
    seen.add(p.title)
    let id: number | null = null
    if (!duplicate && !dryRun) {
      id = createRule(db, {
        title: p.title,
        memo: p.memo,
        priority: p.priority,
        dueTime: p.dueTime,
        pattern: p.pattern,
        startDate: p.startDate,
        endDate: p.endDate,
        active: true,
        areaId,
        estimateMinutes: p.estimateMinutes,
        subtaskTemplates: p.templates,
      }).id
    }
    return {
      action: duplicate ? 'SKIP_DUPLICATE' : 'CREATE',
      id,
      title: p.title,
      pattern: p.pattern,
      startDate: p.startDate,
      endDate: p.endDate,
      dueTime: p.dueTime,
      priority: p.priority,
      estimateMinutes: p.estimateMinutes,
      subtasks: p.templates.map((t) => ({ title: t.title, estimateMinutes: t.estimateMinutes })),
      nextDates: nextOccurrences({ ...p.pattern, startDate: p.startDate, endDate: p.endDate }, day, NEXT_DATES),
    }
  })
}

function createRow(action: 'CREATE' | 'SKIP_DUPLICATE', id: number | null, p: ParsedTask): PlanImportRow {
  return {
    action,
    id,
    title: p.title,
    dueDate: p.dueDate,
    dueTime: p.dueTime,
    priority: p.priority,
    done: p.done,
    estimateMinutes: p.estimateMinutes,
    subtasks: p.subtasks.map((s) => ({
      title: s.title,
      action: 'CREATE',
      done: s.done,
      estimateMinutes: s.estimateMinutes,
      dueDate: s.dueDate,
      scheduled: s.scheduled,
    })),
  }
}

// ---- 既存の親タスクの更新（再計画。api-design 9.3） -----------------------------------

function subtasksOf(db: Db, parentId: number): TaskRow[] {
  return db.tasks.filter((t) => t.parentId === parentId).sort((a, b) => a.id - b.id)
}

/**
 * JSON に書かれた項目だけを変える（書かれていない項目は今の値を残す）。エリアは変えない。
 * サブタスクはタイトルで突き合わせ、未完了なら更新、完了済みならそのまま、無ければ追加する。
 * JSON に無い既存のサブタスクは消さずに残す。
 */
function updateTask(db: Db, parent: TaskRow, p: ParsedTask, now: string, dryRun: boolean): PlanImportRow {
  const existing = new Map<string, TaskRow>()
  for (const sub of subtasksOf(db, parent.id)) {
    if (!existing.has(sub.title)) {
      existing.set(sub.title, sub)
    }
  }
  const subRows: PlanImportRow['subtasks'] = []
  for (const s of p.subtasks) {
    const match = existing.get(s.title)
    existing.delete(s.title)
    const done = p.done || s.done
    if (match !== undefined && isDone(match)) {
      subRows.push({
        title: s.title,
        action: 'KEEP',
        done: true,
        estimateMinutes: match.estimateMinutes,
        dueDate: match.dueDate,
        scheduled: false,
      })
      continue
    }
    if (match === undefined) {
      if (!dryRun) {
        const sub = newTask(
          db,
          {
            title: s.title,
            memo: s.memo,
            dueDate: s.dueDate,
            dueTime: s.dueTime,
            priority: s.priority,
            parentId: parent.id,
            areaId: parent.areaId,
            estimateMinutes: s.estimateMinutes,
          },
          now,
        )
        if (done) {
          changeStatus(sub, 'DONE', now)
        }
      }
      subRows.push({
        title: s.title,
        action: 'CREATE',
        done,
        estimateMinutes: s.estimateMinutes,
        dueDate: s.dueDate,
        scheduled: s.scheduled,
      })
      continue
    }
    if (!dryRun) {
      applyChanges(match, s, now)
      if (done) {
        changeStatus(match, 'DONE', now)
      }
    }
    subRows.push({
      title: s.title,
      action: 'UPDATE',
      done,
      estimateMinutes: s.estimateMinutes ?? match.estimateMinutes,
      dueDate: s.dueDate ?? match.dueDate,
      scheduled: s.scheduled,
    })
  }
  const row: PlanImportRow = {
    action: 'UPDATE',
    id: parent.id,
    title: p.title,
    dueDate: p.dueDate ?? parent.dueDate,
    dueTime: p.dueDate !== null ? p.dueTime : parent.dueTime,
    priority: p.priorityGiven ? p.priority : parent.priority,
    done: p.done,
    estimateMinutes: p.estimateMinutes ?? parent.estimateMinutes,
    subtasks: subRows,
  }
  if (!dryRun) {
    applyChanges(parent, p, now)
    const subs = subtasksOf(db, parent.id)
    if (p.done) {
      // 完了の親は、JSON に無いサブタスクも含めてすべて完了にする
      subs.forEach((sub) => changeStatus(sub, 'DONE', now))
      changeStatus(parent, 'DONE', now)
    } else if (parent.status === 'TODO' && subs.some(isDone)) {
      changeStatus(parent, 'IN_PROGRESS', now)
    }
  }
  return row
}

function applyChanges(task: TaskRow, p: ParsedTask, now: string) {
  if (p.memo !== null) {
    task.memo = p.memo
  }
  if (p.dueDate !== null) {
    task.dueDate = p.dueDate
    task.dueTime = p.dueTime
  }
  if (p.priorityGiven) {
    task.priority = p.priority
  }
  if (p.estimateMinutes !== null) {
    task.estimateMinutes = p.estimateMinutes
  }
  task.updatedAt = now
}

function save(db: Db, p: ParsedTask, areaId: number | null, now: string): number {
  const fields = (t: ParsedTask, parentId: number | null) => ({
    title: t.title,
    memo: t.memo,
    dueDate: t.dueDate,
    dueTime: t.dueTime,
    priority: t.priority,
    parentId,
    areaId,
    estimateMinutes: t.estimateMinutes,
  })
  const parent = newTask(db, fields(p, null), now)
  let anyDone = false
  for (const s of p.subtasks) {
    const sub = newTask(db, fields(s, parent.id), now)
    // 親を完了にするなら、サブタスクもすべて完了にする
    if (p.done || s.done) {
      changeStatus(sub, 'DONE', now)
      anyDone = true
    }
  }
  if (p.done) {
    changeStatus(parent, 'DONE', now)
  } else if (anyDone) {
    changeStatus(parent, 'IN_PROGRESS', now)
  }
  return parent.id
}

// ---- 計画の進み具合（PlanProgressService） ------------------------------------------

/**
 * 「韓国語学習 Step3: …」「expense-flow Step10：…」「読書 第2回: …」。1つ目のグループが計画名、2つ目が番号。
 * Java の正規表現と同じく、空白は ASCII の空白だけを数える。
 */
const STEP_TITLE = /^(.+?)[ \t\n\v\f\r]+[^ \t\n\v\f\r]*?(\d+)[^ \t\n\v\f\r]*?[ \t\n\v\f\r]*[:：]/
const MIN_STEPS = 2

type StepTask = { task: TaskRow; planName: string; number: number }

export function parseStepTitle(title: string): { planName: string; number: number } | null {
  const m = STEP_TITLE.exec(title)
  return m ? { planName: m[1].trim(), number: Number.parseInt(m[2], 10) } : null
}

function stepsByPlanName(db: Db, areaId: number | null): Map<string, StepTask[]> {
  const byName = new Map<string, StepTask[]>()
  for (const task of db.tasks.filter((t) => t.parentId === null).sort((a, b) => a.id - b.id)) {
    if (areaId !== null && task.areaId !== areaId) {
      continue
    }
    const title = parseStepTitle(task.title)
    if (title) {
      const list = byName.get(title.planName) ?? []
      list.push({ task, ...title })
      byName.set(title.planName, list)
    }
  }
  return byName
}

function subtasksByParent(db: Db): Map<number, TaskRow[]> {
  const map = new Map<number, TaskRow[]>()
  for (const t of [...db.tasks].sort((a, b) => a.id - b.id)) {
    if (t.parentId !== null) {
      const list = map.get(t.parentId) ?? []
      list.push(t)
      map.set(t.parentId, list)
    }
  }
  return map
}

function sortedByNumber(steps: StepTask[]): StepTask[] {
  return [...steps].sort((a, b) => a.number - b.number || a.task.id - b.task.id)
}

/** 期限（日付）を過ぎた未完了のタスク。今日が期限のものはまだ遅れではない */
function isOverdueOn(task: TaskRow, day: string): boolean {
  return !isDone(task) && task.dueDate !== null && task.dueDate < day
}

/** 期限を割り振れるサブタスク：期限のある未完了のステップの下で、期限のない未完了のもの（作成順） */
function unscheduledSubtasks(step: TaskRow, subtasks: TaskRow[]): TaskRow[] {
  if (isDone(step) || step.dueDate === null) {
    return []
  }
  return subtasks.filter((s) => !isDone(s) && s.dueDate === null)
}

function toStep(stepTask: StepTask, subtasks: TaskRow[], day: string): PlanStep {
  const task = stepTask.task
  const overdueSubtasks = isDone(task) ? 0 : subtasks.filter((s) => isOverdueOn(s, day)).length
  return {
    id: task.id,
    title: task.title,
    number: stepTask.number,
    status: task.status,
    dueDate: task.dueDate,
    overdue: isOverdueOn(task, day) || overdueSubtasks > 0,
    estimateMinutes: totalEstimate(task, subtasks),
    remainingMinutes: remainingEstimate(task, subtasks),
    subtasksDone: subtasks.filter(isDone).length,
    subtasksTotal: subtasks.length,
    overdueSubtasks,
  }
}

function toPlan(stepTasks: StepTask[], subs: Map<number, TaskRow[]>, day: string): Plan {
  const steps = sortedByNumber(stepTasks).map((s) => toStep(s, subs.get(s.task.id) ?? [], day))
  const doneSteps = steps.filter((s) => s.status === 'DONE').length
  const overdueSteps = steps.filter((s) => s.overdue).length
  const state: PlanState = doneSteps === steps.length ? 'DONE' : overdueSteps > 0 ? 'BEHIND' : 'ON_TRACK'
  const totalMinutes = sumMinutes(steps.map((s) => s.estimateMinutes))
  // 完了のステップは残り 0 を返すので、目安が1つもない計画で「残り 0」にならないよう全体に合わせて null にする
  const remainingMinutes = totalMinutes === null ? null : sumMinutes(steps.map((s) => s.remainingMinutes))
  const dues = steps.map((s) => s.dueDate).filter((d): d is string => d !== null)
  const finalDueDate = dues.length === 0 ? null : dues.reduce((a, b) => (b > a ? b : a))
  const daysLeft = finalDueDate === null ? null : daysBetween(day, finalDueDate) + 1
  const nextStep = steps.find((s) => s.status !== 'DONE')
  const unscheduled = stepTasks.reduce((n, s) => n + unscheduledSubtasks(s.task, subs.get(s.task.id) ?? []).length, 0)
  const weeklyMinutesNeeded =
    state === 'DONE' || remainingMinutes === null || remainingMinutes === 0 || daysLeft === null || daysLeft <= 0
      ? null
      : Math.ceil((remainingMinutes * 7) / daysLeft)
  return {
    name: stepTasks[0].planName,
    areaId: stepTasks[0].task.areaId,
    state,
    totalSteps: steps.length,
    doneSteps,
    overdueSteps,
    totalMinutes,
    remainingMinutes,
    finalDueDate,
    daysLeft,
    weeklyMinutesNeeded,
    nextStepId: nextStep?.id ?? null,
    unscheduledSubtasks: unscheduled,
    steps,
  }
}

/** 進行中の計画を上に、その中では最終期限の近い順（期限なしは後ろ） */
function planOrder(a: Plan, b: Plan): number {
  const done = Number(a.state === 'DONE') - Number(b.state === 'DONE')
  if (done !== 0) {
    return done
  }
  if (a.finalDueDate !== b.finalDueDate) {
    if (a.finalDueDate === null) {
      return 1
    }
    if (b.finalDueDate === null) {
      return -1
    }
    return a.finalDueDate < b.finalDueDate ? -1 : 1
  }
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0
}

export function listPlans(db: Db, areaId: number | null): { items: Plan[] } {
  const subs = subtasksByParent(db)
  const day = today()
  return {
    items: [...stepsByPlanName(db, areaId).values()]
      .filter((steps) => steps.length >= MIN_STEPS)
      .map((steps) => toPlan(steps, subs, day))
      .sort(planOrder),
  }
}

/** 計画のステップを番号順にたどり、期限のないサブタスクへ、そのステップの期間の中で期限を割り振る */
export function scheduleSubtasks(db: Db, body: unknown, dryRun: boolean): SubtaskSchedule {
  const r = new BodyReader(body)
  const rawName = r.string('name')
  if (rawName === null || rawName.trim() === '') {
    r.addError('name', '計画名は必須です')
  }
  r.check()
  const name = rawName!.trim()
  const stepTasks = stepsByPlanName(db, null).get(name) ?? []
  if (stepTasks.length < MIN_STEPS) {
    throw notFound('計画が見つかりません')
  }
  const subs = subtasksByParent(db)
  const day = today()
  const now = nowIso()
  const items: SubtaskSchedule['subtasks'] = []
  let previousDue: string | null = null
  for (const stepTask of sortedByNumber(stepTasks)) {
    const step = stepTask.task
    const targets = unscheduledSubtasks(step, subs.get(step.id) ?? [])
    const dates =
      targets.length === 0
        ? []
        : spread(
            windowStart(previousDue, day),
            step.dueDate!,
            targets.map((t) => t.estimateMinutes),
          )
    targets.forEach((sub, i) => {
      items.push({ id: sub.id, title: sub.title, stepId: step.id, dueDate: dates[i] })
      if (!dryRun) {
        sub.dueDate = dates[i]
        sub.dueTime = null
        sub.updatedAt = now
      }
    })
    if (isDone(step)) {
      previousDue = null
    } else if (step.dueDate !== null) {
      previousDue = step.dueDate
    }
  }
  return { count: items.length, subtasks: items }
}
