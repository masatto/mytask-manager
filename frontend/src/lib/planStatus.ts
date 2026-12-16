import type { Plan } from '../api/plans.ts'
import type { Task, TaskDetail, TaskStatus } from '../api/types.ts'

/**
 * 計画の今の状態を、チャットAIに貼り付けるための文章にする（再計画用。screen-design 8.4）。
 * AI が日付と時間を計算しやすいよう、日付は YYYY-MM-DD、目安は分で書く。
 * 未完了のステップとサブタスクは、タイトルをそのまま使ってもらう（取り込むときにタイトルで突き合わせて更新するため）。
 */
const STATUS_LABELS: Record<TaskStatus, string> = { DONE: '完了', IN_PROGRESS: '進行中', TODO: '未着手' }
const STATE_LABELS: Record<Plan['state'], string> = { ON_TRACK: '順調', BEHIND: '遅れ', DONE: '完了' }
const MEMO_LIMIT = 500

function details(task: Task, today: string): string {
  const parts: string[] = []
  if (task.dueDate) {
    const overdue = task.status !== 'DONE' && task.dueDate < today
    parts.push(`期限 ${task.dueDate}${task.dueTime ? ` ${task.dueTime}` : ''}${overdue ? '（期限切れ）' : ''}`)
  }
  if (task.estimateMinutes != null) {
    parts.push(`目安 ${task.estimateMinutes}分`)
  }
  return parts.length > 0 ? `（${parts.join('、')}）` : ''
}

export function buildPlanStatusText({
  plan,
  steps,
  areaName,
  today,
}: {
  plan: Plan
  /** ステップ（親タスク）の詳細。サブタスクつき。plan.steps と同じ順 */
  steps: TaskDetail[]
  areaName: string | null
  today: string
}): string {
  const lines = [
    '# Orbit に登録済みの計画の進み具合（再計画用）',
    '',
    `- 計画名: ${plan.name}`,
    `- エリア: ${areaName ?? 'なし（null）'}`,
    `- 今日: ${today}`,
    `- 状態: ${STATE_LABELS[plan.state]}${plan.overdueSteps > 0 ? `（期限切れのステップ ${plan.overdueSteps}）` : ''}`,
    `- ステップ: ${plan.totalSteps}件中 ${plan.doneSteps}件 完了`,
  ]
  if (plan.remainingMinutes !== null) {
    lines.push(`- 残りの目安: ${plan.remainingMinutes}分${plan.totalMinutes !== null ? `（全体 ${plan.totalMinutes}分）` : ''}`)
  }
  if (plan.finalDueDate !== null) {
    lines.push(`- 最終期限: ${plan.finalDueDate}`)
  }
  lines.push('', '## ステップ')
  for (const step of steps) {
    lines.push('', `### [${STATUS_LABELS[step.status]}] ${step.title}${details(step, today)}`)
    if (step.memo) {
      const memo = step.memo.length > MEMO_LIMIT ? `${step.memo.slice(0, MEMO_LIMIT)}…` : step.memo
      lines.push(...memo.split('\n').map((line) => `> ${line}`))
    }
    for (const sub of step.subtasks ?? []) {
      lines.push(`- [${STATUS_LABELS[sub.status]}] ${sub.title}${details(sub, today)}`)
    }
  }
  lines.push(
    '',
    '## 見直しのときのお願い',
    '',
    '- 完了したステップは JSON に出さない',
    '- 未完了のステップとサブタスクは、上のタイトルを一字一句そのまま使う（Orbit はタイトルで突き合わせて更新する。タイトルを変えると別のタスクとして増える）',
    '- 完了したサブタスクは変えない。新しく足すステップは、今ある最後の番号の続きにする',
    '- 要らなくなったステップやサブタスクは、JSON から消しても Orbit からは消えないので、表の中で「Orbit で削除する」と知らせる',
  )
  return lines.join('\n')
}
