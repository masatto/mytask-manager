import type { TaskRow } from './store.ts'

/**
 * 目安時間の集計（バックエンドの Estimates。api-design 10章）。
 * サブタスクに目安があるときは、サブタスクの目安がその作業の内訳なので親の目安は数えない。
 */

/** null（目安なし）を除いた合計。1件もなければ null */
export function sumMinutes(minutes: (number | null)[]): number | null {
  const present = minutes.filter((m): m is number => m !== null)
  return present.length === 0 ? null : present.reduce((a, b) => a + b, 0)
}

function sum(tasks: TaskRow[]): number | null {
  return sumMinutes(tasks.map((t) => t.estimateMinutes))
}

function hasSubtaskEstimates(subtasks: TaskRow[]): boolean {
  return subtasks.some((s) => s.estimateMinutes !== null)
}

/** 親タスク1件の作業全体の目安。サブタスクに目安があればその合計、なければ親の目安 */
export function totalEstimate(parent: TaskRow, subtasks: TaskRow[]): number | null {
  return hasSubtaskEstimates(subtasks) ? sum(subtasks) : parent.estimateMinutes
}

/** 親タスク1件の残りの目安。完了なら 0。サブタスクに目安があれば未完了のサブタスクの合計 */
export function remainingEstimate(parent: TaskRow, subtasks: TaskRow[]): number | null {
  if (parent.status === 'DONE') {
    return 0
  }
  if (!hasSubtaskEstimates(subtasks)) {
    return parent.estimateMinutes
  }
  return sum(subtasks.filter((s) => s.status !== 'DONE')) ?? 0
}
