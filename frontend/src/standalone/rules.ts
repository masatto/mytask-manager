import type { PatternType, Rule, Weekday } from '../api/types.ts'
import { PRIORITIES } from '../api/types.ts'
import { checkAreaExists } from './areas.ts'
import { BodyReader, blankToNull, notFound, unreadable, validation } from './errors.ts'
import type { Db, RuleRow, TaskRow } from './store.ts'
import { newTask } from './tasks.ts'
import { dateOf, dayOfWeek, lengthOfMonth, nowIso, plusDays, plusMonths, today, yearMonth } from './time.ts'

/** 繰り返しルール（バックエンドの RuleService・RecurrencePattern・RecurrenceGenerator。api-design 4・5章） */

const PATTERN_TYPES: readonly PatternType[] = ['DAILY', 'WEEKLY', 'MONTHLY', 'MANUAL']
const WEEKDAYS: readonly Weekday[] = ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN']
const LAST_DAY = -1
const PREVIEW_COUNT = 3

// ---- 発生日の計算（RecurrencePattern） ---------------------------------------------

export type Pattern = {
  type: PatternType
  daysOfWeek: Weekday[] | null
  dayOfMonth: number | null
  startDate: string
  endDate: string | null
}

function isWeeklyDay(p: Pattern, date: string): boolean {
  return (p.daysOfWeek ?? []).includes(WEEKDAYS[dayOfWeek(date) - 1])
}

function monthlyDate(p: Pattern, ym: { year: number; month: number }): string {
  const last = lengthOfMonth(ym.year, ym.month)
  const day = p.dayOfMonth === LAST_DAY ? last : Math.min(p.dayOfMonth!, last)
  return dateOf(ym.year, ym.month, day)
}

/** date 以前で最も新しい発生日（停止中に逃した回は、この1件だけを生成する） */
export function latestOnOrBefore(p: Pattern, date: string): string | null {
  const candidate = p.endDate !== null && p.endDate < date ? p.endDate : date
  let found: string | null = null
  switch (p.type) {
    case 'DAILY':
      found = candidate
      break
    case 'WEEKLY':
      for (let i = 0; i < 7; i++) {
        const d = plusDays(candidate, -i)
        if (isWeeklyDay(p, d)) {
          found = d
          break
        }
      }
      break
    case 'MONTHLY': {
      const ym = yearMonth(candidate)
      const inMonth = monthlyDate(p, ym)
      found = inMonth > candidate ? monthlyDate(p, plusMonths(ym, -1)) : inMonth
      break
    }
    case 'MANUAL':
      found = null
  }
  return found !== null && found >= p.startDate ? found : null
}

/** date 以降で最も早い発生日 */
export function nextOnOrAfter(p: Pattern, date: string): string | null {
  const candidate = date < p.startDate ? p.startDate : date
  let found: string | null = null
  switch (p.type) {
    case 'DAILY':
      found = candidate
      break
    case 'WEEKLY':
      for (let i = 0; i < 7; i++) {
        const d = plusDays(candidate, i)
        if (isWeeklyDay(p, d)) {
          found = d
          break
        }
      }
      break
    case 'MONTHLY': {
      const ym = yearMonth(candidate)
      const inMonth = monthlyDate(p, ym)
      found = inMonth < candidate ? monthlyDate(p, plusMonths(ym, 1)) : inMonth
      break
    }
    case 'MANUAL':
      found = null
  }
  return found !== null && (p.endDate === null || found <= p.endDate) ? found : null
}

/** date 以降の発生日を最大 count 件 */
export function nextOccurrences(p: Pattern, date: string, count: number): string[] {
  const result: string[] = []
  let from = date
  while (result.length < count) {
    const next = nextOnOrAfter(p, from)
    if (next === null) {
      break
    }
    result.push(next)
    from = plusDays(next, 1)
  }
  return result
}

function patternOf(rule: RuleRow): Pattern {
  return {
    type: rule.patternType,
    daysOfWeek: rule.daysOfWeek,
    dayOfMonth: rule.dayOfMonth,
    startDate: rule.startDate,
    endDate: rule.endDate,
  }
}

/** 今日以降で次に生成する日付。停止中・終了済みなら null */
function nextOccurrence(rule: RuleRow, day: string): string | null {
  if (!rule.active) {
    return null
  }
  const from =
    rule.lastGeneratedDate !== null && rule.lastGeneratedDate >= day ? plusDays(rule.lastGeneratedDate, 1) : day
  return nextOnOrAfter(patternOf(rule), from)
}

// ---- 生成（RecurrenceGenerator） ---------------------------------------------------

/** 有効なルールすべてについて、今日以前の直近の回を生成する。1件の失敗で全体を止めない */
export function generateAll(db: Db): number {
  let generated = 0
  for (const rule of db.rules.filter((r) => r.active)) {
    try {
      if (generate(db, rule)) {
        generated++
      }
    } catch (e) {
      console.error(`Failed to generate task for rule ${rule.id}`, e)
    }
  }
  return generated
}

/** 1つのルールについて生成する。生成した親タスクを返す */
function generate(db: Db, rule: RuleRow): TaskRow | null {
  if (!rule.active) {
    return null
  }
  const occurrence = latestOnOrBefore(patternOf(rule), today())
  if (occurrence === null) {
    return null
  }
  if (rule.lastGeneratedDate !== null && occurrence <= rule.lastGeneratedDate) {
    return null
  }
  let parent: TaskRow | null = null
  // バックアップの復元などで同じ回が既にある場合は作らない
  if (!db.tasks.some((t) => t.recurrenceRuleId === rule.id && t.occurrenceDate === occurrence)) {
    parent = createTasks(db, rule, rule.title, occurrence, rule.dueTime, occurrence)
  }
  rule.lastGeneratedDate = occurrence
  return parent
}

/**
 * ルールのひな形から親タスクとサブタスクを作る。
 * @param occurrence 繰り返しの回として作るときの発生日。手動で作るときは null
 */
function createTasks(
  db: Db,
  rule: RuleRow,
  title: string,
  dueDate: string | null,
  dueTime: string | null,
  occurrence: string | null,
): TaskRow {
  const now = nowIso()
  const parent = newTask(
    db,
    {
      title,
      memo: rule.memo,
      dueDate,
      dueTime,
      priority: rule.priority,
      parentId: null,
      areaId: rule.areaId,
      estimateMinutes: rule.estimateMinutes,
    },
    now,
  )
  if (occurrence !== null) {
    parent.recurrenceRuleId = rule.id
    parent.occurrenceDate = occurrence
  }
  for (const template of rule.subtaskTemplates) {
    newTask(
      db,
      {
        title: template.title,
        memo: null,
        dueDate: null,
        dueTime: null,
        priority: template.priority,
        parentId: parent.id,
        areaId: rule.areaId,
        estimateMinutes: template.estimateMinutes,
      },
      now,
    )
  }
  return parent
}

// ---- API（RuleService） ----------------------------------------------------------

function toResponse(rule: RuleRow): Rule {
  return {
    id: rule.id,
    title: rule.title,
    memo: rule.memo,
    priority: rule.priority,
    dueTime: rule.dueTime,
    pattern: { type: rule.patternType, daysOfWeek: rule.daysOfWeek, dayOfMonth: rule.dayOfMonth },
    startDate: rule.startDate,
    endDate: rule.endDate,
    active: rule.active,
    areaId: rule.areaId,
    estimateMinutes: rule.estimateMinutes,
    subtaskTemplates: rule.subtaskTemplates.map((t) => ({ ...t })),
    nextOccurrence: nextOccurrence(rule, today()),
    lastGeneratedDate: rule.lastGeneratedDate,
    createdAt: rule.createdAt,
    updatedAt: rule.updatedAt,
  }
}

function findRule(db: Db, id: number): RuleRow {
  const rule = db.rules.find((r) => r.id === id)
  if (!rule) {
    throw notFound('ルールが見つかりません')
  }
  return rule
}

export function listRules(db: Db, areaId: number | null): { items: Rule[] } {
  return {
    items: [...db.rules]
      .sort((a, b) => a.id - b.id)
      .filter((r) => areaId === null || r.areaId === areaId)
      .map(toResponse),
  }
}

export function getRule(db: Db, id: number): Rule {
  return toResponse(findRule(db, id))
}

/** PatternDto を読む（@NotNull @Valid） */
function readPattern(r: BodyReader) {
  const pr = r.nested('pattern')
  if (pr === null) {
    r.addError('pattern', 'パターンは必須です')
    return null
  }
  const type = pr.enumValue('type', PATTERN_TYPES)
  if (type === null) {
    pr.addError('type', 'パターンは必須です')
  }
  const rawDays = pr.array('daysOfWeek')
  let daysOfWeek: Weekday[] | null = null
  if (rawDays !== null) {
    const set = new Set<Weekday>()
    for (const d of rawDays) {
      if (typeof d !== 'string' || !(WEEKDAYS as readonly string[]).includes(d)) {
        throw unreadable()
      }
      set.add(d as Weekday)
    }
    // EnumSet と同じく月曜始まりの順にする
    daysOfWeek = WEEKDAYS.filter((w) => set.has(w))
  }
  return { type: type!, daysOfWeek, dayOfMonth: pr.integer('dayOfMonth') }
}

/** パターンの項目間チェック（Bean Validation で表せない部分） */
function toPattern(
  dto: { type: PatternType; daysOfWeek: Weekday[] | null; dayOfMonth: number | null },
  startDate: string,
  endDate: string | null,
): Pattern {
  if (endDate !== null && endDate < startDate) {
    throw validation('endDate', '終了日は開始日以降にしてください')
  }
  switch (dto.type) {
    case 'WEEKLY':
      if (dto.daysOfWeek === null || dto.daysOfWeek.length === 0) {
        throw validation('pattern.daysOfWeek', '曜日を1つ以上選んでください')
      }
      return { type: 'WEEKLY', daysOfWeek: dto.daysOfWeek, dayOfMonth: null, startDate, endDate }
    case 'MONTHLY': {
      const day = dto.dayOfMonth
      if (day === null || (day !== LAST_DAY && (day < 1 || day > 31))) {
        throw validation('pattern.dayOfMonth', '日付は1〜31または末日を選んでください')
      }
      return { type: 'MONTHLY', daysOfWeek: null, dayOfMonth: day, startDate, endDate }
    }
    default:
      return { type: dto.type, daysOfWeek: null, dayOfMonth: null, startDate, endDate }
  }
}

const ESTIMATE_RANGE = '目安時間は1〜9999分で入力してください'

/** RuleRequest を読み、ルールに反映する */
function apply(db: Db, rule: RuleRow, body: unknown) {
  const r = new BodyReader(body)
  const title = r.requiredText('title', 200, 'タイトルは必須です', 'タイトルは200文字以内で入力してください')
  const memo = r.optionalText('memo', 10000, 'メモは10000文字以内で入力してください')
  const priority = r.requiredEnum('priority', PRIORITIES, '優先度は必須です')
  const dueTime = r.time('dueTime')
  const pattern = readPattern(r)
  const startDate = r.date('startDate')
  if (startDate === null) {
    r.addError('startDate', '開始日は必須です')
  }
  const endDate = r.date('endDate')
  const active = r.boolean('active')
  const areaId = r.integer('areaId')
  const estimateMinutes = r.estimate('estimateMinutes', ESTIMATE_RANGE)
  const rawTemplates = r.array('subtaskTemplates')
  if (rawTemplates !== null && rawTemplates.length > 20) {
    r.addError('subtaskTemplates', 'サブタスクのひな形は20件までです')
  }
  const templates = (rawTemplates ?? []).map((t, i) => {
    const tr = r.nested(`subtaskTemplates[${i}]`, t)
    if (tr === null) {
      throw unreadable()
    }
    return {
      title: tr.requiredText('title', 200, 'サブタスクのタイトルは必須です', 'タイトルは200文字以内で入力してください'),
      priority: tr.requiredEnum('priority', PRIORITIES, '優先度は必須です'),
      estimateMinutes: tr.estimate('estimateMinutes', ESTIMATE_RANGE),
    }
  })
  r.check()

  checkAreaExists(db, areaId, 'areaId')
  const p = toPattern(pattern!, startDate!, endDate)
  rule.areaId = areaId
  rule.estimateMinutes = estimateMinutes
  rule.title = title.trim()
  rule.memo = blankToNull(memo)
  rule.priority = priority
  rule.dueTime = dueTime
  rule.patternType = p.type
  rule.daysOfWeek = p.daysOfWeek
  rule.dayOfMonth = p.dayOfMonth
  rule.startDate = p.startDate
  rule.endDate = p.endDate
  rule.active = active === null || active
  rule.subtaskTemplates = templates.map((t) => ({ ...t, title: t.title.trim() }))
  rule.updatedAt = nowIso()
}

export function createRule(db: Db, body: unknown): Rule {
  const now = nowIso()
  const rule = { id: 0, createdAt: now, lastGeneratedDate: null } as RuleRow
  apply(db, rule, body)
  rule.id = db.nextId.rule++
  db.rules.push(rule)
  // 今日以前の直近の発生日があれば、すぐに生成する（api-design 7章 決定事項3）
  generate(db, rule)
  return toResponse(rule)
}

export function updateRule(db: Db, id: number, body: unknown): Rule {
  const rule = findRule(db, id)
  apply(db, rule, body)
  // 変更は次回生成分から反映する。生成済みの回は lastGeneratedDate により作り直されない
  generate(db, rule)
  return toResponse(rule)
}

export function setRuleActive(db: Db, id: number, body: unknown): Rule {
  const r = new BodyReader(body)
  const active = r.boolean('active')
  if (active === null) {
    r.addError('active', '有効/停止の指定は必須です')
  }
  r.check()
  const rule = findRule(db, id)
  rule.active = active!
  rule.updatedAt = nowIso()
  if (active) {
    // 再開したときは、停止中に逃した回のうち直近の1件を生成する
    generate(db, rule)
  }
  return toResponse(rule)
}

/** ルールをひな形にして、今すぐ親タスクとサブタスクを作る（api-design 4.3）。繰り返しの回としては記録しない */
export function createTaskFromRule(db: Db, id: number, body: unknown) {
  const r = new BodyReader(body)
  const title = r.optionalText('title', 200, 'タイトルは200文字以内で入力してください')
  const dueDate = r.date('dueDate')
  const dueTime = r.time('dueTime')
  r.check()
  if (dueDate === null && dueTime !== null) {
    throw validation('dueTime', '時刻だけの期限は設定できません。日付も入力してください')
  }
  const rule = findRule(db, id)
  const parentTitle = title === null || title.trim() === '' ? rule.title : title.trim()
  const parent = createTasks(db, rule, parentTitle, dueDate, dueTime, null)
  return { id: parent.id, title: parent.title, dueDate: parent.dueDate }
}

/** 生成済みのタスクは残り、ルールへの参照だけが外れる（ON DELETE SET NULL） */
export function deleteRule(db: Db, id: number) {
  findRule(db, id)
  db.rules = db.rules.filter((r) => r.id !== id)
  for (const task of db.tasks) {
    if (task.recurrenceRuleId === id) {
      task.recurrenceRuleId = null
    }
  }
}

export function previewRule(body: unknown): { occurrences: string[] } {
  const r = new BodyReader(body)
  const pattern = readPattern(r)
  const startDate = r.date('startDate')
  if (startDate === null) {
    r.addError('startDate', '開始日は必須です')
  }
  const endDate = r.date('endDate')
  r.check()
  return { occurrences: nextOccurrences(toPattern(pattern!, startDate!, endDate), today(), PREVIEW_COUNT) }
}
