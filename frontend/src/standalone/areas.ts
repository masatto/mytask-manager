import { AREA_COLORS, MAX_AREAS, type Area, type AreaColor } from '../api/areas.ts'
import { BodyReader, LocalApiError, validation } from './errors.ts'
import type { AreaRow, Db } from './store.ts'
import { nowIso } from './time.ts'

/** エリアの管理（バックエンドの AreaService。api-design 8章） */

function sortedAreas(db: Db): AreaRow[] {
  return [...db.areas].sort((a, b) => a.position - b.position || a.id - b.id)
}

function toResponse(db: Db, area: AreaRow): Area {
  return {
    id: area.id,
    name: area.name,
    color: area.color as AreaColor,
    taskCount: db.tasks.filter((t) => t.areaId === area.id && t.parentId === null).length,
    ruleCount: db.rules.filter((r) => r.areaId === area.id).length,
  }
}

export function listAreas(db: Db): { items: Area[] } {
  return { items: sortedAreas(db).map((a) => toResponse(db, a)) }
}

function readRequest(body: unknown): { name: string; color: AreaColor } {
  const r = new BodyReader(body)
  const name = r.requiredText('name', 20, '名前は必須です', '名前は20文字以内で入力してください')
  const color = r.enumValue('color', AREA_COLORS)
  if (color === null) {
    r.addError('color', '色は必須です')
  }
  r.check()
  return { name: name.trim(), color: color! }
}

function checkUniqueName(areas: AreaRow[], name: string, selfId: number | null) {
  const lower = name.toLowerCase()
  if (areas.some((a) => a.id !== selfId && a.name.toLowerCase() === lower)) {
    throw validation('name', '同じ名前のエリアがあります')
  }
}

function findArea(db: Db, id: number): AreaRow {
  const area = db.areas.find((a) => a.id === id)
  if (!area) {
    throw new LocalApiError(404, 'NOT_FOUND', 'エリアが見つかりません')
  }
  return area
}

export function createArea(db: Db, body: unknown): Area {
  const { name, color } = readRequest(body)
  const areas = sortedAreas(db)
  if (areas.length >= MAX_AREAS) {
    throw validation('name', `エリアは${MAX_AREAS}個までです`)
  }
  checkUniqueName(areas, name, null)
  const now = nowIso()
  const area: AreaRow = {
    id: db.nextId.area++,
    name,
    color,
    position: areas.length === 0 ? 0 : areas[areas.length - 1].position + 1,
    createdAt: now,
    updatedAt: now,
  }
  db.areas.push(area)
  return toResponse(db, area)
}

export function updateArea(db: Db, id: number, body: unknown): Area {
  const { name, color } = readRequest(body)
  const area = findArea(db, id)
  checkUniqueName(db.areas, name, id)
  area.name = name
  area.color = color
  area.updatedAt = nowIso()
  return toResponse(db, area)
}

/** 並び順を、渡された ID の順にする。すべてのエリアを1回ずつ含めること */
export function reorderAreas(db: Db, body: unknown): { items: Area[] } {
  const r = new BodyReader(body)
  const raw = r.array('ids')
  if (raw === null) {
    r.addError('ids', '並び順は必須です')
  }
  r.check()
  const ids = raw!.map((v, i) => {
    const id = r.nested(`ids[${i}]`, { v })?.integer('v') ?? null
    if (id === null) {
      throw validation(`ids[${i}]`, 'must not be null')
    }
    return id
  })
  const existing = new Set(db.areas.map((a) => a.id))
  const unique = new Set(ids)
  if (ids.length !== existing.size || unique.size !== existing.size || ![...unique].every((id) => existing.has(id))) {
    throw validation('ids', 'すべてのエリアを1回ずつ指定してください')
  }
  ids.forEach((id, i) => {
    findArea(db, id).position = i
  })
  return listAreas(db)
}

/** エリアを削除する。そのエリアのタスク（サブタスクも）とルールは moveTo のエリア（null なら未分類）に移す */
export function deleteArea(db: Db, id: number, moveTo: number | null) {
  findArea(db, id)
  if (moveTo !== null && (moveTo === id || !db.areas.some((a) => a.id === moveTo))) {
    throw validation('moveTo', '移動先のエリアが見つかりません')
  }
  for (const task of db.tasks) {
    if (task.areaId === id) {
      task.areaId = moveTo
    }
  }
  for (const rule of db.rules) {
    if (rule.areaId === id) {
      rule.areaId = moveTo
    }
  }
  db.areas = db.areas.filter((a) => a.id !== id)
}

/** 指定されたエリアがあることを確かめる（null は未分類として通す） */
export function checkAreaExists(db: Db, id: number | null, field: string) {
  if (id !== null && !db.areas.some((a) => a.id === id)) {
    throw validation(field, 'エリアが見つかりません')
  }
}
