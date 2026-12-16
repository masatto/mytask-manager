import { apiFetch } from './client.ts'
import type { Pattern, Priority } from './types.ts'

/** POST /api/plan-import の本文（api-design 9章）。日付などは文字列のまま送り、解釈はサーバーで行う */
export type PlanTaskInput = {
  title: string
  memo?: string | null | undefined
  dueDate?: string | null | undefined
  dueTime?: string | null | undefined
  priority?: string | null | undefined
  done?: boolean | null | undefined
  /** 目安時間（分） */
  estimateMinutes?: number | null | undefined
}

/** 繰り返しルール（api-design 9.2）。パターンの種類・曜日・日付などは文字列のまま送り、解釈はサーバーで行う */
export type PlanRuleInput = {
  title: string
  memo?: string | null | undefined
  priority?: string | null | undefined
  dueTime?: string | null | undefined
  pattern: {
    type: string
    daysOfWeek?: string[] | null | undefined
    /** MONTHLY の日付（1〜31、末日は -1） */
    dayOfMonth?: number | null | undefined
  }
  /** 省略すると今日から */
  startDate?: string | null | undefined
  endDate?: string | null | undefined
  estimateMinutes?: number | null | undefined
  /** サブタスクのひな形 */
  subtasks?: { title: string; priority?: string | null | undefined; estimateMinutes?: number | null | undefined }[] | null | undefined
}

export type PlanImportRequest = {
  areaId: number | null
  /** 期限のないサブタスクに、ステップの期間の中で期限を割り振るか（api-design 11.2） */
  scheduleSubtasks: boolean
  tasks: (PlanTaskInput & { subtasks?: PlanTaskInput[] | null | undefined })[]
  rules: PlanRuleInput[]
  /** 同じタイトルの未完了の親タスクを、飛ばさずに更新するか（再計画。api-design 9.3） */
  updateExisting: boolean
}

export type PlanImportRow = {
  action: 'CREATE' | 'UPDATE' | 'SKIP_DUPLICATE'
  /** 登録した親タスクのID（dryRun と飛ばした行では null）。更新する行では dryRun でも更新先のID */
  id: number | null
  title: string
  dueDate: string | null
  dueTime: string | null
  priority: Priority
  done: boolean
  estimateMinutes: number | null
  subtasks: {
    title: string
    /** 更新する親の行で、追加（CREATE）・更新（UPDATE）・完了済みでそのまま（KEEP）のどれか。新しい親ではすべて CREATE */
    action: 'CREATE' | 'UPDATE' | 'KEEP'
    done: boolean
    estimateMinutes: number | null
    dueDate: string | null
    /** 期限を自動で割り振ったもの */
    scheduled: boolean
  }[]
}

export type PlanImportRuleRow = {
  action: 'CREATE' | 'SKIP_DUPLICATE'
  /** 登録したルールのID（dryRun と飛ばした行では null） */
  id: number | null
  title: string
  pattern: Pattern
  startDate: string
  endDate: string | null
  dueTime: string | null
  priority: Priority
  estimateMinutes: number | null
  subtasks: { title: string; estimateMinutes: number | null }[]
  /** 今日以降の発生日（最大3件。手動のルールは空） */
  nextDates: string[]
}

export type PlanImportResult = {
  /** 登録する（した）親タスクの数 */
  created: number
  /** 更新する（した）親タスクの数 */
  updated: number
  skipped: number
  tasks: PlanImportRow[]
  /** 登録する（した）繰り返しルールの数 */
  rulesCreated: number
  rulesSkipped: number
  rules: PlanImportRuleRow[]
}

/** dryRun なら登録せず、登録する内容と飛ばす内容だけを返す */
export function importPlan(request: PlanImportRequest, dryRun: boolean): Promise<PlanImportResult> {
  return apiFetch(`/plan-import?dryRun=${dryRun}`, { method: 'POST', body: JSON.stringify(request) })
}
